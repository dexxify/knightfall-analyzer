import { closeSync, openSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Qwen3-TTS 12Hz 1.7B VoiceDesign, run on ONNX Runtime from the export published by WaveKat
 * (wavekat/Qwen3-TTS-1.7B-VoiceDesign-ONNX, Apache-2.0). This is a TypeScript port of that
 * export's reference script `generate_onnx.py`: same input construction, same sampling.
 *
 * Pipeline: tokens + voice instruction -> embeddings -> talker (predicts codebook 0 of each
 * 80 ms frame) -> code predictor (codebooks 1-15 of that frame) -> vocoder (24 kHz audio).
 * Nothing here knows about coaches or the UI.
 */

type Ort = typeof import('onnxruntime-node')
type Session = import('onnxruntime-node').InferenceSession
type Tokenizer = { encode(text: string, opts?: { add_special_tokens?: boolean }): number[] }

interface Config {
  tts_pad_token_id: number
  tts_bos_token_id: number
  tts_eos_token_id: number
  codec_eos_token_id: number
  codec_think_id: number
  codec_nothink_id: number
  codec_think_bos_id: number
  codec_think_eos_id: number
  codec_pad_id: number
  codec_bos_id: number
  talker_hidden_size: number
  talker_num_layers: number
  talker_vocab_size: number
  talker_num_code_groups: number
  cp_num_layers: number
  cp_num_kv_heads: number
  cp_head_dim: number
  codec_language_id: Record<string, number>
  sample_rate: number
}

/** A 2-D float32 .npy array, fully in memory. */
interface Matrix {
  rows: number
  cols: number
  data: Float32Array
}

function parseNpyHeader(buf: Buffer): { offset: number; shape: number[] } {
  if (buf.readUInt32BE(0) !== 0x934e554d) throw new Error('Not a .npy file')
  const major = buf[6]
  const len = major === 1 ? buf.readUInt16LE(8) : buf.readUInt32LE(8)
  const start = major === 1 ? 10 : 12
  const header = buf.subarray(start, start + len).toString('latin1')
  if (!/'descr':\s*'<f4'/.test(header)) throw new Error(`Unsupported .npy dtype in header: ${header}`)
  if (/'fortran_order':\s*True/.test(header)) throw new Error('Fortran-ordered .npy files are not supported')
  const shape = (/'shape':\s*\(([^)]*)\)/.exec(header)?.[1] ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map(Number)
  return { offset: start + len, shape }
}

function loadNpy(file: string): Matrix {
  const buf = readFileSync(file)
  const { offset, shape } = parseNpyHeader(buf)
  const n = shape.reduce((a, b) => a * b, 1)
  const bytes = buf.subarray(offset, offset + n * 4)
  // Copy into a fresh, 4-byte aligned buffer.
  const data = new Float32Array(n)
  new Uint8Array(data.buffer).set(bytes)
  return { rows: shape[0], cols: shape.length > 1 ? shape[1] : 1, data }
}

/** The text embedding table is 1.2 GB; rows are read from disk on demand instead of loaded. */
class NpyRows {
  private fd: number
  private offset: number
  readonly cols: number
  private cache = new Map<number, Float32Array>()
  constructor(file: string) {
    this.fd = openSync(file, 'r')
    const head = Buffer.alloc(256)
    readSync(this.fd, head, 0, 256, 0)
    const { offset, shape } = parseNpyHeader(head)
    this.offset = offset
    this.cols = shape[1]
  }
  row(i: number): Float32Array {
    const hit = this.cache.get(i)
    if (hit) return hit
    const out = new Float32Array(this.cols)
    readSync(this.fd, new Uint8Array(out.buffer), 0, this.cols * 4, this.offset + i * this.cols * 4)
    if (this.cache.size < 4096) this.cache.set(i, out)
    return out
  }
  close(): void {
    closeSync(this.fd)
  }
}

const rowOf = (m: Matrix, i: number): Float32Array => m.data.subarray(i * m.cols, (i + 1) * m.cols)

function add(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length)
  for (let i = 0; i < a.length; i++) out[i] = a[i] + b[i]
  return out
}

/** y = x @ W.T + b, with W stored [out, in]. */
function linear(x: Float32Array, w: Matrix, b: Matrix): Float32Array {
  const out = new Float32Array(w.rows)
  for (let o = 0; o < w.rows; o++) {
    let s = b.data[o]
    const base = o * w.cols
    for (let i = 0; i < w.cols; i++) s += x[i] * w.data[base + i]
    out[o] = s
  }
  return out
}

/** Small deterministic PRNG so a coach's voice can be reproduced. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function sampleTopK(logits: Float32Array, topK: number, temperature: number, rand: () => number): number {
  const n = logits.length
  const idx: number[] = []
  for (let i = 0; i < n; i++) if (logits[i] !== -Infinity) idx.push(i)
  idx.sort((a, b) => logits[b] - logits[a])
  const keep = idx.slice(0, Math.min(topK, idx.length))
  const max = logits[keep[0]] / temperature
  const probs = keep.map((i) => Math.exp(logits[i] / temperature - max))
  const total = probs.reduce((a, b) => a + b, 0)
  let r = rand() * total
  for (let k = 0; k < keep.length; k++) {
    r -= probs[k]
    if (r <= 0) return keep[k]
  }
  return keep[keep.length - 1]
}

export interface GenerateOptions {
  text: string
  /** Voice and delivery description, e.g. "A deep male voice, shouting furiously." */
  instruct: string
  language?: string
  seed?: number
  temperature?: number
  topK?: number
  repetitionPenalty?: number
  maxFrames?: number
  signal?: AbortSignal
}

export class Qwen3TtsRuntime {
  private ort!: Ort
  private cfg!: Config
  private tok!: Tokenizer
  private textEmb!: NpyRows
  private fc1w!: Matrix
  private fc1b!: Matrix
  private fc2w!: Matrix
  private fc2b!: Matrix
  private codecEmb!: Matrix
  private cpEmb: Matrix[] = []
  private prefill!: Session
  private decode!: Session
  private cp!: Session
  private vocoder!: Session
  private projCache = new Map<number, Float32Array>()
  /** Which execution provider actually loaded: 'dml' (GPU) or 'cpu'. */
  device = 'cpu'

  private constructor(private readonly dir: string) {}

  static async load(dir: string, variant: 'int4' | 'fp32' = 'int4'): Promise<Qwen3TtsRuntime> {
    const rt = new Qwen3TtsRuntime(dir)
    await rt.init(variant)
    return rt
  }

  private async init(variant: string): Promise<void> {
    this.ort = await import('onnxruntime-node')
    this.cfg = JSON.parse(readFileSync(join(this.dir, 'config.json'), 'utf8')) as Config
    const { PreTrainedTokenizer } = await import('@huggingface/transformers')
    const tj = JSON.parse(readFileSync(join(this.dir, 'tokenizer', 'tokenizer.json'), 'utf8'))
    const tc = JSON.parse(readFileSync(join(this.dir, 'tokenizer', 'tokenizer_config.json'), 'utf8'))
    this.tok = new PreTrainedTokenizer(tj, tc) as unknown as Tokenizer
    const e = (n: string): string => join(this.dir, 'embeddings', `${n}.npy`)
    this.textEmb = new NpyRows(e('text_embedding'))
    this.fc1w = loadNpy(e('text_projection_fc1_weight'))
    this.fc1b = loadNpy(e('text_projection_fc1_bias'))
    this.fc2w = loadNpy(e('text_projection_fc2_weight'))
    this.fc2b = loadNpy(e('text_projection_fc2_bias'))
    this.codecEmb = loadNpy(e('talker_codec_embedding'))
    for (let i = 0; i < this.cfg.talker_num_code_groups - 1; i++) this.cpEmb.push(loadNpy(e(`cp_codec_embedding_${i}`)))

    const m = (n: string): string => join(this.dir, variant, `${n}.onnx`)
    const open = async (file: string, gpu: boolean): Promise<Session> =>
      this.ort.InferenceSession.create(file, {
        executionProviders: gpu ? ['dml', 'cpu'] : ['cpu'],
        graphOptimizationLevel: 'all',
        logSeverityLevel: 3
      })
    // The GPU provider is tried first on Windows; anything it cannot take falls back to the CPU.
    const gpu = process.platform === 'win32' && process.env.KNIGHTFALL_TTS_CPU !== '1'
    try {
      this.prefill = await open(m('talker_prefill'), gpu)
      this.decode = await open(m('talker_decode'), gpu)
      this.cp = await open(m('code_predictor'), gpu)
      this.vocoder = await open(m('vocoder'), gpu)
      this.device = gpu ? 'dml' : 'cpu'
    } catch (err) {
      if (!gpu) throw err
      this.prefill = await open(m('talker_prefill'), false)
      this.decode = await open(m('talker_decode'), false)
      this.cp = await open(m('code_predictor'), false)
      this.vocoder = await open(m('vocoder'), false)
      this.device = 'cpu'
    }
  }

  private textProj(id: number): Float32Array {
    const hit = this.projCache.get(id)
    if (hit) return hit
    const h = linear(this.textEmb.row(id), this.fc1w, this.fc1b)
    for (let i = 0; i < h.length; i++) h[i] = h[i] / (1 + Math.exp(-h[i]))
    const out = linear(h, this.fc2w, this.fc2b)
    if (this.projCache.size < 8192) this.projCache.set(id, out)
    return out
  }

  private f32(data: Float32Array, dims: number[]): import('onnxruntime-node').Tensor {
    return new this.ort.Tensor('float32', data, dims)
  }
  private i64(values: number[], dims: number[]): import('onnxruntime-node').Tensor {
    return new this.ort.Tensor('int64', BigInt64Array.from(values.map((v) => BigInt(v))), dims)
  }

  /** Synthesise one utterance. Returns 24 kHz mono samples. */
  async generate(o: GenerateOptions): Promise<Float32Array> {
    const c = this.cfg
    const H = c.talker_hidden_size
    const rand = mulberry32(o.seed ?? Math.floor(Math.random() * 2 ** 31))
    const temperature = o.temperature ?? 0.9
    const topK = o.topK ?? 50
    const repPen = o.repetitionPenalty ?? 1.05
    const maxFrames = o.maxFrames ?? Math.min(1500, 60 + o.text.length * 3)

    const inputIds = this.tok.encode(`<|im_start|>assistant\n${o.text}<|im_end|>\n<|im_start|>assistant\n`, { add_special_tokens: false })
    const instructIds = o.instruct ? this.tok.encode(`<|im_start|>user\n${o.instruct}<|im_end|>\n`, { add_special_tokens: false }) : []

    const lang = c.codec_language_id[(o.language ?? 'english').toLowerCase()]
    const codecPrefix = lang !== undefined ? [c.codec_think_id, c.codec_think_bos_id, lang, c.codec_think_eos_id] : [c.codec_nothink_id, c.codec_think_bos_id, c.codec_think_eos_id]

    const pad = this.textProj(c.tts_pad_token_id)
    const bos = this.textProj(c.tts_bos_token_id)
    const eos = this.textProj(c.tts_eos_token_id)
    const codecPad = rowOf(this.codecEmb, c.codec_pad_id)
    const codecBos = rowOf(this.codecEmb, c.codec_bos_id)

    const rows: Float32Array[] = []
    for (const id of instructIds) rows.push(this.textProj(id))
    for (const id of inputIds.slice(0, 3)) rows.push(this.textProj(id))
    for (const id of codecPrefix) rows.push(add(pad, rowOf(this.codecEmb, id)))
    rows.push(add(bos, codecPad))
    for (const id of inputIds.slice(3, -5)) rows.push(add(this.textProj(id), codecPad))
    rows.push(add(eos, codecPad))
    rows.push(add(pad, codecBos))

    const T = rows.length
    const embeds = new Float32Array(T * H)
    rows.forEach((r, i) => embeds.set(r, i * H))
    const pos: number[] = []
    for (let k = 0; k < 3; k++) for (let i = 0; i < T; i++) pos.push(i)

    const pre = await this.prefill.run({
      inputs_embeds: this.f32(embeds, [1, T, H]),
      attention_mask: this.i64(new Array(T).fill(1), [1, T]),
      position_ids: this.i64(pos, [3, 1, T])
    })
    const preNames = this.prefill.outputNames
    let logits = pre[preNames[0]]
    let hidden = pre[preNames[1]]
    // Stack per-layer KV outputs into [layers, 1, kv_heads, T, head_dim].
    const L = c.talker_num_layers
    const k0 = pre[preNames[2]]
    const layerSize = k0.data.length
    const pastK = new Float32Array(L * layerSize)
    const pastV = new Float32Array(L * layerSize)
    for (let l = 0; l < L; l++) {
      pastK.set(pre[preNames[2 + l * 2]].data as Float32Array, l * layerSize)
      pastV.set(pre[preNames[3 + l * 2]].data as Float32Array, l * layerSize)
    }
    let pastKeys = this.f32(pastK, [L, ...k0.dims])
    let pastValues = this.f32(pastV, [L, ...k0.dims])

    const V = c.talker_vocab_size
    const G = c.talker_num_code_groups
    const codes: number[][] = []
    const generated: number[] = []
    let current = T

    for (let step = 0; step < maxFrames; step++) {
      if (o.signal?.aborted) throw new Error('Cancelled')
      const ld = logits.data as Float32Array
      const last = Float32Array.from(ld.subarray(ld.length - V))
      for (let i = V - 1024; i < V; i++) if (i !== c.codec_eos_token_id) last[i] = -Infinity
      if (step < 2) last[c.codec_eos_token_id] = -Infinity
      if (repPen !== 1 && generated.length) {
        for (const t of new Set(generated)) last[t] = last[t] > 0 ? last[t] / repPen : last[t] * repPen
      }
      const g0 = sampleTopK(last, topK, temperature, rand)
      if (g0 === c.codec_eos_token_id) break
      generated.push(g0)

      // Code predictor: the other 15 codebooks of this frame.
      const frame = [g0]
      const hd = hidden.data as Float32Array
      const talkerHidden = hd.subarray(hd.length - H)
      let cpIn = new Float32Array(2 * H)
      cpIn.set(talkerHidden, 0)
      cpIn.set(rowOf(this.codecEmb, g0), H)
      let cpLen = 2
      let cpK = this.f32(new Float32Array(0), [c.cp_num_layers, 1, c.cp_num_kv_heads, 0, c.cp_head_dim])
      let cpV = this.f32(new Float32Array(0), [c.cp_num_layers, 1, c.cp_num_kv_heads, 0, c.cp_head_dim])
      for (let g = 0; g < G - 1; g++) {
        const out = await this.cp.run({
          inputs_embeds: this.f32(cpIn, [1, cpLen, H]),
          generation_steps: this.i64([g], [1]),
          past_keys: cpK,
          past_values: cpV
        })
        const n = this.cp.outputNames
        const lg = out[n[0]].data as Float32Array
        const vocab = this.cpEmb[g].rows
        const tok = sampleTopK(Float32Array.from(lg.subarray(lg.length - vocab)), topK, temperature, rand)
        frame.push(tok)
        cpK = out[n[1]]
        cpV = out[n[2]]
        cpIn = Float32Array.from(rowOf(this.cpEmb[g], tok))
        cpLen = 1
      }
      codes.push(frame)

      // Next talker input: sum of all 16 codebook embeddings plus the trailing pad.
      const next = Float32Array.from(rowOf(this.codecEmb, g0))
      for (let g = 0; g < G - 1; g++) {
        const r = rowOf(this.cpEmb[g], frame[g + 1])
        for (let i = 0; i < H; i++) next[i] += r[i]
      }
      for (let i = 0; i < H; i++) next[i] += pad[i]

      const dec = await this.decode.run({
        inputs_embeds: this.f32(next, [1, 1, H]),
        attention_mask: this.i64(new Array(current + 1).fill(1), [1, current + 1]),
        position_ids: this.i64([current, current, current], [3, 1, 1]),
        past_keys: pastKeys,
        past_values: pastValues
      })
      const dn = this.decode.outputNames
      logits = dec[dn[0]]
      hidden = dec[dn[1]]
      pastKeys = dec[dn[2]]
      pastValues = dec[dn[3]]
      current++
    }

    if (codes.length === 0) return new Float32Array(0)
    const F = codes.length
    const flat: number[] = []
    for (let g = 0; g < G; g++) for (let f = 0; f < F; f++) flat.push(codes[f][g])
    const voc = await this.vocoder.run({ codes: this.i64(flat, [1, G, F]) })
    return Float32Array.from(voc[this.vocoder.outputNames[0]].data as Float32Array)
  }

  get sampleRate(): number {
    return this.cfg.sample_rate
  }

  async dispose(): Promise<void> {
    for (const s of [this.prefill, this.decode, this.cp, this.vocoder]) await s?.release?.()
    this.textEmb?.close()
  }
}

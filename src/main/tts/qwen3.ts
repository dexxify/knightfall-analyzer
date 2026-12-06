import { copyFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { InstallState, TtsVoice } from '@shared/types'
import type { CoachProfile } from '@shared/coach'
import { paths } from '../system/paths'
import { downloadFiles, isDownloading, reportProgress } from '../system/download'
import { TtsError, type EngineDescriptor, type SynthRequest, type SynthResult, type TtsEngine } from './engine'
import { Qwen3TtsRuntime } from './qwen3-runtime'
import manifest from './qwen3-files.json'

/**
 * Qwen3-TTS VoiceDesign (Apache-2.0). Each coach's voice is designed from the plain-language
 * description in its profile, and every sentence can carry a delivery instruction
 * ("shouting", "whispering"…), which is what makes this engine expressive.
 */
const ID = 'tts:qwen3'
const BASE = `https://huggingface.co/${manifest.repo}/resolve/${manifest.revision}`
const TOTAL = manifest.files.reduce((s, f) => s + f.sizeBytes, 0)

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

/** What a delivery tag asks the voice to do. Unknown tags are passed through as written. */
const DELIVERY: Record<string, string> = {
  shouting: 'shouting loudly',
  screaming: 'screaming furiously at the top of the lungs, completely losing it',
  yelling: 'yelling loudly',
  whispering: 'whispering quietly and intimately',
  laughing: 'laughing while speaking',
  sighing: 'with a long, disappointed sigh',
  angry: 'angry and aggressive',
  furious: 'absolutely furious, shouting',
  excited: 'extremely excited and energetic',
  hyped: 'hyped up and shouting with excitement',
  disgusted: 'disgusted and disbelieving',
  sarcastic: 'dripping with sarcasm',
  deadpan: 'flat, deadpan and unimpressed',
  cold: 'cold, quiet and menacing',
  calm: 'calm and gentle',
  sad: 'sad and disappointed',
  dramatic: 'theatrical and dramatic'
}

export function deliveryFor(style: string | undefined): string {
  if (!style) return ''
  const key = style.toLowerCase().trim()
  return DELIVERY[key] ?? key
}

export class Qwen3Engine implements TtsEngine {
  readonly descriptor: EngineDescriptor = {
    id: 'qwen3',
    name: 'Qwen3-TTS',
    tier: 'highest',
    license: 'Apache-2.0 (code and weights)',
    description:
      'The most expressive voices: each coach gets a voice designed from their description, and they can shout, scream, whisper, laugh or sigh when the moment calls for it. Uses your graphics card when it can.',
    sizeBytes: () => TOTAL,
    minMemoryGb: 6,
    needsGpu: false
  }
  private rt: Qwen3TtsRuntime | null = null
  private loading: Promise<Qwen3TtsRuntime> | null = null
  private queue: Promise<unknown> = Promise.resolve()

  private dir(): string {
    return join(paths.ttsModels(), 'qwen3-voicedesign')
  }

  state(): { state: InstallState; message?: string } {
    if (isDownloading(ID)) return { state: 'downloading' }
    const present = manifest.files.filter((f) => existsSync(join(this.dir(), f.path)))
    if (present.length === 0) return { state: 'not_installed' }
    const intact = manifest.files.every((f) => existsSync(join(this.dir(), f.path)) && statSync(join(this.dir(), f.path)).size === f.sizeBytes)
    const copies = manifest.copies.every((c) => existsSync(join(this.dir(), c.to)))
    return intact && copies ? { state: 'installed' } : { state: 'broken', message: 'Some voice model files are missing or incomplete. Use Repair to finish the download.' }
  }

  async install(): Promise<void> {
    await downloadFiles(
      ID,
      'Qwen3-TTS voice engine',
      manifest.files.map((f) => ({ url: `${BASE}/${f.path}`, dest: join(this.dir(), f.path), sizeBytes: f.sizeBytes, sha256: (f as { sha256?: string }).sha256 }))
    )
    // The two talker graphs share identical weights; one download, two names.
    for (const c of manifest.copies) copyFileSync(join(this.dir(), c.from), join(this.dir(), c.to))
    await this.unload()
    reportProgress({ id: ID, label: 'Qwen3-TTS voice engine', receivedBytes: TOTAL, totalBytes: TOTAL, phase: 'done', message: 'Qwen3-TTS is installed' })
  }

  async remove(): Promise<void> {
    await this.unload()
    rmSync(this.dir(), { recursive: true, force: true })
  }

  /** Voices are designed per coach, so there is no fixed list. */
  voices(): TtsVoice[] {
    return []
  }

  voiceFor(coach: CoachProfile): string {
    return coach.voice.design || 'A clear, natural adult voice.'
  }

  private load(): Promise<Qwen3TtsRuntime> {
    if (this.rt) return Promise.resolve(this.rt)
    if (this.state().state !== 'installed') return Promise.reject(new TtsError('The Qwen3-TTS voice engine is not installed. Install it from Settings → Voice.'))
    this.loading ??= Qwen3TtsRuntime.load(this.dir())
      .then((rt) => (this.rt = rt))
      .catch((e) => {
        this.loading = null
        throw new TtsError(`Qwen3-TTS could not be loaded: ${e instanceof Error ? e.message : e}`)
      })
    return this.loading
  }

  get device(): string {
    return this.rt?.device ?? 'not loaded'
  }

  synthesize(req: SynthRequest): Promise<SynthResult> {
    const job = async (): Promise<SynthResult> => {
      const rt = await this.load()
      const voice = req.voice && req.voice.length > 20 ? req.voice : req.coach ? this.voiceFor(req.coach) : 'A clear, natural adult voice.'
      const pace = req.speed >= 1.15 ? ' Speaking fast.' : req.speed <= 0.85 ? ' Speaking slowly.' : ''
      const delivery = deliveryFor(req.style)
      const instruct = `${voice}${delivery ? ` Right now: ${delivery}.` : ''}${pace}`
      const samples = await rt.generate({
        text: req.text,
        instruct,
        // The same seed for a coach keeps the designed voice as stable as the model allows.
        seed: hash(req.coach?.id ?? voice),
        temperature: 0.8
      })
      if (samples.length === 0) throw new TtsError('Qwen3-TTS produced no audio for this sentence.')
      return { samples, sampleRate: rt.sampleRate }
    }
    const run = this.queue.then(job, job)
    this.queue = run.catch(() => undefined)
    return run
  }

  async unload(): Promise<void> {
    const rt = this.rt
    this.rt = null
    this.loading = null
    await rt?.dispose()
  }
}

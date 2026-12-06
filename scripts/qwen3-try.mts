// Standalone check of the Qwen3-TTS engine: node --import tsx scripts/qwen3-try.mts <model-dir> <out-dir>
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Qwen3TtsRuntime } from '../src/main/tts/qwen3-runtime'
import { encodeWav } from '../src/main/tts/engine'
import { deliveryFor } from '../src/main/tts/qwen3'
const [dir, out] = process.argv.slice(2)
let t = Date.now()
const rt = await Qwen3TtsRuntime.load(dir)
console.log(`loaded in ${Date.now() - t} ms on ${rt.device}`)
const lines = [
  ['toxic-scream', 'An energetic, loud, casual young adult male voice with an American accent.', 'screaming', 'What the actual fuck was that? You hung your bishop for no reason, you braindead clown!'],
  ['psychopath-whisper', 'A soft, unnervingly calm adult female voice.', 'whispering', 'Shh. Your king has no squares left. Isn\'t that lovely?'],
  ['grandmaster-calm', 'A deep, mature, composed male voice in his sixties with a measured British accent.', '', 'Knight to f3 develops a piece and keeps control of the centre.']
] as const
for (const [name, voice, style, text] of lines) {
  const d = deliveryFor(style || undefined)
  t = Date.now()
  const s = await rt.generate({ text, instruct: `${voice}${d ? ` Right now: ${d}.` : ''}`, seed: 7, temperature: 0.8 })
  const ms = Date.now() - t
  const sec = s.length / rt.sampleRate
  writeFileSync(join(out, `${name}.wav`), encodeWav(s, rt.sampleRate))
  console.log(`${name}: ${sec.toFixed(1)} s of audio in ${(ms / 1000).toFixed(1)} s (${(sec / (ms / 1000)).toFixed(2)}x real time)`)
}
await rt.dispose()

import Faad2ModuleFactory from './faad2_wasm.mjs'
import wasmUrl from './faad2_wasm.wasm?url'

const SAMPLE_RATE = {
  1: 8000,
  2: 16000,
  3: 22050,
  4: 32000,
  5: 44100,
  6: 48000,
  7: 64000,
  8: 88200,
  9: 96000
}

const INPUT_PAD = 64
const INITIAL_INPUT_CAPACITY = 8192

let sharedRuntimePromise = null

const handleRegistry = new FinalizationRegistry(({ module, handle }) => {
  if (handle && module?._destroy_decoder) {
    try {
      module._destroy_decoder(handle)
    } catch {}
  }
})

function getSharedRuntime() {
  if (!sharedRuntimePromise) {
    sharedRuntimePromise = (async () => {
      const module = await Faad2ModuleFactory({
        locateFile: (path) => (path.endsWith('.wasm') ? wasmUrl : path)
      })
      let inPtr = module._malloc(INITIAL_INPUT_CAPACITY)
      let inCapacity = INITIAL_INPUT_CAPACITY

      const ensureInputBuffer = (requiredBytes) => {
        if (requiredBytes <= inCapacity) return inPtr
        const nextCapacity = Math.max(requiredBytes, inCapacity * 2)
        const nextPtr = module._malloc(nextCapacity)
        if (!nextPtr) {
          throw new Error('Failed to allocate FAAD2 WASM input buffer')
        }
        module._free(inPtr)
        inPtr = nextPtr
        inCapacity = nextCapacity
        return inPtr
      }

      return { module, ensureInputBuffer }
    })().catch((err) => {
      sharedRuntimePromise = null
      throw err
    })
  }
  return sharedRuntimePromise
}

class FAAD2Decoder {
  constructor({ output, error }) {
    this.runtime = null
    this.module = null
    this.handle = 0
    this.initialized = false
    this.output = output
    this.error = error
  }

  _releaseHandle() {
    if (this.handle && this.module?._destroy_decoder) {
      const handle = this.handle
      this.handle = 0
      handleRegistry.unregister(this)
      this.module._destroy_decoder(handle)
    }
    this.initialized = false
  }

  async configure({ codec, description }) {
    const asc = new Uint8Array(description)

    try {
      if (!this.runtime) {
        this.runtime = await getSharedRuntime()
        this.module = this.runtime.module
      }

      this._releaseHandle()

      const ascPtr = this.runtime.ensureInputBuffer(asc.length)
      this.module.HEAPU8.set(asc, ascPtr)

      const handle = this.module._create_decoder(ascPtr, asc.length)
      if (!handle) {
        throw new Error('Failed to initialize FAAD2 decoder')
      }

      this.handle = handle
      handleRegistry.register(this, { module: this.module, handle }, this)
      this.initialized = true

      console.debug(
        'FAAD2Decoder: configured',
        codec,
        Array.from(asc)
          .map((b) => `0x${b.toString(16).padStart(2, '0').toUpperCase()}`)
          .join(', ')
      )
    } catch (err) {
      this.error(new DOMException(err.message, 'InvalidStateError'))
    }
  }

  async reset() {
    this._releaseHandle()
  }

  close() {
    this._releaseHandle()
  }

  async decode(chunk) {
    if (!this.runtime || !this.handle || !this.initialized) {
      throw new Error('Decoder not initialized')
    }

    const input = new Uint8Array(chunk.byteLength)
    chunk.copyTo(input)

    const inputLength = input.length
    const inPtr = this.runtime.ensureInputBuffer(inputLength + INPUT_PAD)
    this.module.HEAPU8.set(input, inPtr)
    this.module.HEAPU8.fill(0, inPtr + inputLength, inPtr + inputLength + INPUT_PAD)

    const packed = this.module._decode_frame_handle(
      this.handle,
      inPtr,
      inputLength,
      0,
      0
    )

    if (packed <= 0) {
      return
    }

    const outPtr = this.module._get_last_decoded_ptr()
    if (!outPtr) {
      return
    }

    const samplerateIndex = (packed >>> 28) & 0xf
    const numChannels = (packed >>> 24) & 0xf
    const samples = packed & 0xffffff
    const samplerate = SAMPLE_RATE[samplerateIndex] || 0

    const numFrames = samples / numChannels
    const planeSize = numFrames * Float32Array.BYTES_PER_ELEMENT

    const raw = new Float32Array(this.module.HEAPU8.buffer, outPtr, samples)
    const buffer = new ArrayBuffer(planeSize * numChannels)
    const left = new Float32Array(buffer, 0, numFrames)
    const right = new Float32Array(buffer, planeSize, numFrames)

    for (let i = 0; i < numFrames; i++) {
      left[i] = raw[i * 2]
      right[i] = raw[i * 2 + 1]
    }

    const audioData = new AudioData({
      format: 'f32-planar',
      sampleRate: samplerate,
      numberOfFrames: numFrames,
      numberOfChannels: 2,
      timestamp: chunk.timestamp,
      data: buffer,
      transfer: [buffer]
    })

    this.output(audioData)
  }
}

export default FAAD2Decoder

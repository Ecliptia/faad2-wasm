import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

let Faad2ModuleFactory
try {
  const module = await import('./faad2_wasm.mjs')
  Faad2ModuleFactory = module.default
} catch (err) {
  throw new Error(`Failed to load FAAD2 WASM module: ${err.message}`)
}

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
      const wasmPath = join(__dirname, 'faad2_wasm.wasm')
      const wasmBinary = await readFile(wasmPath)
      const module = await Faad2ModuleFactory({ wasmBinary })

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

      return {
        module,
        ensureInputBuffer
      }
    })().catch((err) => {
      sharedRuntimePromise = null
      throw err
    })
  }
  return sharedRuntimePromise
}

class FAAD2NodeDecoder {
  constructor() {
    this.runtime = null
    this.module = null
    this.handle = 0
    this.initialized = false
    this.sampleRate = 0
    this.channels = 0
    this.ready = this._init()
  }

  async _init() {
    if (!this.runtime) {
      const runtime = await getSharedRuntime()
      this.runtime = runtime
      this.module = runtime.module
    }
  }

  /**
   * Automatically detects AudioSpecificConfig (ASC) from first AAC frame
   * @param {Buffer} aacData - Raw AAC data or ADTS
   * @returns {Buffer} - Extracted AudioSpecificConfig
   */
  _extractASC(aacData) {
    if (aacData.length >= 7) {
      const syncword = (aacData[0] << 4) | (aacData[1] >> 4)
      if (syncword === 0xfff) {
        const profile = ((aacData[2] >> 6) & 0x03) + 1
        const sampleRateIndex = (aacData[2] >> 2) & 0x0f
        const channelConfig =
          ((aacData[2] & 0x01) << 2) | ((aacData[3] >> 6) & 0x03)

        const asc = Buffer.alloc(2)
        asc[0] = (profile << 3) | (sampleRateIndex >> 1)
        asc[1] = ((sampleRateIndex & 0x01) << 7) | (channelConfig << 3)
        return asc
      }
    }

    if (aacData.length >= 2) {
      return aacData.subarray(0, 2)
    }

    throw new Error('Unable to extract AudioSpecificConfig')
  }

  /**
   * Remove ADTS header if present
   * @param {Buffer} aacData - AAC frame with possible ADTS header
   * @returns {Buffer} - Raw AAC data without header
   */
  _stripADTS(aacData) {
    if (aacData.length >= 7) {
      const syncword = (aacData[0] << 4) | (aacData[1] >> 4)
      if (syncword === 0xfff) {
        const protectionAbsent = aacData[1] & 0x01
        const headerSize = protectionAbsent ? 7 : 9
        return aacData.subarray(headerSize)
      }
    }
    return aacData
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

  /**
   * Initialize decoder with ASC (can be provided or auto-detected)
   * @param {Buffer} ascOrFirstFrame - ASC or first AAC frame
   * @param {boolean} autoDetect - If true, attempts to auto-detect ASC
   */
  async configure(ascOrFirstFrame, autoDetect = true) {
    await this.ready

    this._releaseHandle()

    const asc =
      autoDetect && ascOrFirstFrame.length > 2
        ? this._extractASC(ascOrFirstFrame)
        : ascOrFirstFrame

    const ascPtr = this.runtime.ensureInputBuffer(asc.length)
    this.module.HEAPU8.set(asc, ascPtr)

    const handle = this.module._create_decoder(ascPtr, asc.length)
    if (!handle) {
      throw new Error('Failed to initialize FAAD2 decoder')
    }

    this.handle = handle
    handleRegistry.register(this, { module: this.module, handle }, this)
    this.initialized = true
  }

  _decodeRaw(frameData) {
    if (!this.runtime || !this.handle || !this.initialized) {
      throw new Error('Decoder not initialized. Call configure() first.')
    }

    const rawAAC = this._stripADTS(frameData)
    const inputLength = rawAAC.length
    const inPtr = this.runtime.ensureInputBuffer(inputLength + INPUT_PAD)

    this.module.HEAPU8.set(rawAAC, inPtr)
    this.module.HEAPU8.fill(0, inPtr + inputLength, inPtr + inputLength + INPUT_PAD)

    const packed = this.module._decode_frame_handle(
      this.handle,
      inPtr,
      inputLength,
      0,
      0
    )

    if (packed <= 0) {
      return null
    }

    const outPtr = this.module._get_last_decoded_ptr()
    if (!outPtr) {
      return null
    }

    const samplerateIndex = (packed >>> 28) & 0xf
    const numChannels = (packed >>> 24) & 0xf
    const samples = packed & 0xffffff
    const samplerate = SAMPLE_RATE[samplerateIndex] || 0

    this.sampleRate = samplerate
    this.channels = numChannels

    return {
      view: new Float32Array(this.module.HEAPU8.buffer, outPtr, samples),
      sampleRate: samplerate,
      channels: numChannels,
      samplesPerChannel: samples / numChannels
    }
  }

  /**
   * Decode AAC frame
   * @param {Buffer} frameData - AAC frame (with or without ADTS header)
   * @returns {Object} - { pcm: Float32Array, sampleRate: number, channels: number, samplesPerChannel: number }
   */
  decode(frameData) {
    const raw = this._decodeRaw(frameData)
    if (!raw) return null

    return {
      pcm: raw.view.slice(),
      sampleRate: raw.sampleRate,
      channels: raw.channels,
      samplesPerChannel: raw.samplesPerChannel
    }
  }

  /**
   * Decode and convert to PCM Int16 (compatible with most Node.js audio libraries)
   * @param {Buffer} frameData - AAC frame
   * @returns {Object} - { pcm: Int16Array, sampleRate: number, channels: number, samplesPerChannel: number }
   */
  decodeInt16(frameData) {
    const raw = this._decodeRaw(frameData)
    if (!raw) return null

    const { view } = raw
    const pcmInt16 = new Int16Array(view.length)
    for (let i = 0; i < view.length; i++) {
      const s = view[i]
      pcmInt16[i] = (s < -1 ? -1 : s > 1 ? 1 : s) * 32767
    }

    return {
      pcm: pcmInt16,
      sampleRate: raw.sampleRate,
      channels: raw.channels,
      samplesPerChannel: raw.samplesPerChannel
    }
  }

  /**
   * Decode and return PCM separated by channel
   * @param {Buffer} frameData - AAC frame
   * @returns {Object} - { channelData: Float32Array[], sampleRate: number, channels: number }
   */
  decodePlanar(frameData) {
    const raw = this._decodeRaw(frameData)
    if (!raw) return null

    const { view, channels, samplesPerChannel } = raw
    const channelData = []
    for (let ch = 0; ch < channels; ch++) {
      const channelSamples = new Float32Array(samplesPerChannel)
      for (let i = 0; i < samplesPerChannel; i++) {
        channelSamples[i] = view[i * channels + ch]
      }
      channelData.push(channelSamples)
    }

    return {
      channelData,
      sampleRate: raw.sampleRate,
      channels
    }
  }

  reset() {
    this._releaseHandle()
    this.sampleRate = 0
    this.channels = 0
  }

  free() {
    this.reset()
  }

  destroy() {
    this.reset()
  }
}

export default FAAD2NodeDecoder

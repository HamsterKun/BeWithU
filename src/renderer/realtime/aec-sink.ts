export class AecSink {
  private dest: MediaStreamAudioDestinationNode | null = null
  private pc1: RTCPeerConnection | null = null
  private pc2: RTCPeerConnection | null = null
  private audioEl: HTMLAudioElement | null = null
  private generation = 0
  /** 本地回环断开（例如网卡切换）：声音走在这条链路上，断了就等于 AI 静音 */
  onLost: (() => void) | null = null

  async attach(ctx: AudioContext, source: AudioNode): Promise<void> {
    this.detach(source)
    const gen = ++this.generation

    const dest = ctx.createMediaStreamDestination()
    const pc1 = new RTCPeerConnection()
    const pc2 = new RTCPeerConnection()
    const audioEl = document.createElement('audio')
    audioEl.autoplay = true

    const cleanupLocal = (): void => {
      try {
        audioEl.pause()
        audioEl.srcObject = null
        pc1.close()
        pc2.close()
      } catch {
        /* ignore */
      }
    }

    try {
      pc1.onicecandidate = (e) => {
        if (e.candidate) void pc2.addIceCandidate(e.candidate).catch(() => {})
      }
      pc2.onicecandidate = (e) => {
        if (e.candidate) void pc1.addIceCandidate(e.candidate).catch(() => {})
      }

      const remoteReady = new Promise<MediaStream>((resolve) => {
        pc2.ontrack = (e) => resolve(e.streams[0] ?? new MediaStream([e.track]))
      })

      for (const track of dest.stream.getAudioTracks()) pc1.addTrack(track, dest.stream)

      const offer = await pc1.createOffer()
      if (gen !== this.generation) {
        cleanupLocal()
        return
      }
      await pc1.setLocalDescription(offer)
      await pc2.setRemoteDescription(offer)
      const answer = await pc2.createAnswer()
      if (gen !== this.generation) {
        cleanupLocal()
        return
      }
      await pc2.setLocalDescription(answer)
      await pc1.setRemoteDescription(answer)

      const remoteStream = await remoteReady
      if (gen !== this.generation) {
        cleanupLocal()
        return
      }
      audioEl.srcObject = remoteStream
      await audioEl.play()
      if (gen !== this.generation) {
        cleanupLocal()
        return
      }

      source.disconnect()
      source.connect(dest)

      this.dest = dest
      this.pc1 = pc1
      this.pc2 = pc2
      this.audioEl = audioEl

      const checkLost = (): void => {
        if (gen !== this.generation) return
        if (pc1.connectionState === 'failed' || pc1.connectionState === 'disconnected') this.onLost?.()
      }
      pc1.onconnectionstatechange = checkLost
      checkLost()
    } catch (e) {
      cleanupLocal()
      throw e
    }
  }

  detach(source?: AudioNode | null, fallbackDestination?: AudioNode | null): void {
    this.generation++
    try {
      if (this.audioEl) {
        this.audioEl.pause()
        this.audioEl.srcObject = null
      }
      this.pc1?.close()
      this.pc2?.close()
    } catch {
      /* ignore */
    }
    this.audioEl = null
    this.pc1 = null
    this.pc2 = null
    this.dest = null

    if (source && fallbackDestination) {
      try {
        source.disconnect()
        source.connect(fallbackDestination)
      } catch {
        /* ignore */
      }
    }
  }
}

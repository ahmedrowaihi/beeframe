import { canEncodeAudio, MediaStreamAudioTrackSource, MediaStreamVideoTrackSource, Mp4OutputFormat, NullTarget, Output, Quality } from "mediabunny"

export interface Broadcast {
  /** A camera and microphone, from `getUserMedia`. A track turned off with `enabled` keeps sending black or silence. */
  readonly stream: MediaStream
  /** Where the Worker is: pushes go to `<origin>/ingest/<channel>/<track>/<file>`. */
  readonly origin: string
  readonly channel: string
}

const pushedTrack = async (broadcast: Broadcast, track: string, extension: string, add: (output: Output) => void) => {
  const put = (name: string, parts: Array<Uint8Array<ArrayBuffer>>) =>
    fetch(`${broadcast.origin}/ingest/${broadcast.channel}/${track}/${name}`, { method: "PUT", body: new Blob(parts) })
  let head = new Uint8Array()
  let n = 0
  const output = new Output({
    target: new NullTarget(),
    format: new Mp4OutputFormat({
      fastStart: "fragmented",
      minimumFragmentDuration: 1,
      onFtyp: (data) => {
        head = data.slice()
      },
      onMoov: (data) => void put(`init.${extension}`, [head, data.slice()]),
      onMoof: (data) => {
        head = data.slice()
      },
      onMdat: (data) => void put(`${++n}.${extension}`, [head, data.slice()])
    })
  })
  add(output)
  await output.start()
  return output
}

/**
 * Broadcast a camera to the Worker: one fragmented MP4 per track, its init and then each `moof`+`mdat` a second or so
 * long, pushed as DASH-IF Interface-1 objects. The returned function finishes both tracks and stops the stream.
 */
export const publish = async (broadcast: Broadcast): Promise<() => Promise<void>> => {
  const [video] = broadcast.stream.getVideoTracks()
  const [audio] = broadcast.stream.getAudioTracks()
  if (video === undefined || audio === undefined) throw new Error("the stream needs a video and an audio track")
  const audioCodec = (await canEncodeAudio("aac")) ? "aac" : "opus"
  const outputs = [
    await pushedTrack(broadcast, "v0", "cmfv", (output) =>
      output.addVideoTrack(
        new MediaStreamVideoTrackSource(video, { codec: "avc", quality: new Quality(1e6), keyFrameInterval: 1, hardwareAcceleration: "prefer-software" })
      )),
    await pushedTrack(broadcast, "a0", "cmfa", (output) =>
      output.addAudioTrack(new MediaStreamAudioTrackSource(audio, { codec: audioCodec, quality: new Quality(128e3) })))
  ]
  return async () => {
    await Promise.all(outputs.map((output) => output.finalize()))
    for (const track of broadcast.stream.getTracks()) track.stop()
  }
}

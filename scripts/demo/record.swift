// Records the main display, everything on it included, until it gets SIGTERM or SIGINT:  record <file.mov> [fps]
import AVFoundation
import ScreenCaptureKit

final class Recorder: NSObject, SCRecordingOutputDelegate, SCStreamDelegate {
  func recordingOutputDidStartRecording(_ output: SCRecordingOutput) { print("recording") }
  func recordingOutputDidFinishRecording(_ output: SCRecordingOutput) { exit(0) }
  func recordingOutput(_ output: SCRecordingOutput, didFailWithError error: any Error) { fail(error) }
  func stream(_ stream: SCStream, didStopWithError error: any Error) { fail(error) }
  func fail(_ error: any Error) {
    FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
    exit(1)
  }
}

setvbuf(stdout, nil, _IOLBF, 0)
let file = URL(fileURLWithPath: CommandLine.arguments[1])
let fps = CommandLine.arguments.count > 2 ? Int32(CommandLine.arguments[2])! : 60
let recorder = Recorder()

func start() async throws -> SCStream {
  let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
  let filter = SCContentFilter(display: content.displays[0], excludingWindows: [])
  let picture = SCStreamConfiguration()
  picture.width = Int(filter.contentRect.width * CGFloat(filter.pointPixelScale))
  picture.height = Int(filter.contentRect.height * CGFloat(filter.pointPixelScale))
  picture.minimumFrameInterval = CMTime(value: 1, timescale: fps)
  picture.showsCursor = true
  let output = SCRecordingOutputConfiguration()
  output.outputURL = file
  output.videoCodecType = .hevc
  let capture = SCStream(filter: filter, configuration: picture, delegate: recorder)
  try capture.addRecordingOutput(SCRecordingOutput(configuration: output, delegate: recorder))
  capture.startCapture { if let error = $0 { recorder.fail(error) } }
  return capture
}

var capture: SCStream?
Task { @MainActor in
  do { capture = try await start() } catch { recorder.fail(error) }
}
let stops = [SIGINT, SIGTERM].map { number in
  signal(number, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
  source.setEventHandler { capture?.stopCapture { _ in } }
  source.resume()
  return source
}
withExtendedLifetime(stops) { RunLoop.main.run() }

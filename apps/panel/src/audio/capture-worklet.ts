/**
 * This code runs on the browser's audio rendering thread and sends each microphone block to the page. Store
 * it as text and load it with a Blob so it travels in the panel bundle without requiring a static file at a
 * deployment-specific path.
 */
export const CAPTURE_PROCESSOR = "deskvoice-capture";

export const CAPTURE_WORKLET_SOURCE = `
class ARCANEX VoiceCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor("${CAPTURE_PROCESSOR}", ARCANEX VoiceCapture);
`;

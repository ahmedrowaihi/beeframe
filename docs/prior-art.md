# Prior art — read before building anything here

| project | what it is | why we do not rebuild it | gap it leaves us |
| --- | --- | --- | --- |
| [livesim2](https://github.com/Dash-Industry-Forum/livesim2) | DASH-IF live source simulator, Go, self-hostable. Loops a VoD asset into live synced to UTC; low-latency chunking, MPD Patch, multi-Period, subtitles and CEA-608, `$Number$`/`$Time$`, SCTE-35 and server-guided ads, DRM and ECCP, content steering, cyclic `statuscode` and `traffic` faults, CMAF ingest push, C2PA. | We did in the end: proxying to it would have lost HLS for live streams and the studio's byte-level, playlist and SCTE-35 faults, and live is only a manifest computed per request over media we already build. | DASH only; its faults are cyclic status codes and traffic patterns, without a run's recorded requests, CMCD or findings. |
| [CTA WAVE Streaming Media Test Suite – Devices](https://www.cta.tech/Resources/Standards/WAVE-Project/WAVE-Streaming-Media-Test-Suite-Devices) ([deploy repo](https://github.com/cta-wave/dpctf-deploy)) | Device playback conformance for CMAF over MSE/EME, aimed at TVs, sticks and set-top boxes. Test Runner plus a Device Observation Framework. | The industry standard for device conformance, with a better observation method than we would invent: QR codes in video, white noise cross-correlated in audio. | Heavyweight: assumes a capture rig. Does not test your own player build against a stream and fault you choose, or compare its runs while you tune. |
| [DASH-IF test assets](https://testassets.dashif.org/) | Curated static vectors. | Good baseline conformance content. | Static, not parameterised, no faults. |
| [DASH-IF conformance validator](https://conformance.dashif.org/) | Validates a manifest against DASH, CMAF, DVB-DASH, HbbTV, CTA WAVE. | We assert *behaviour*; let it assert syntax. | Says nothing about how a player behaves. |
| Apple bipbop / [mux.dev test streams](https://test-streams.mux.dev/) | Long-standing HLS reference streams. | Useful sanity baselines. | Not parameterised, nothing recorded. |

**Summary:** generating *live* streams and observing *devices* are solved. What is left is
(a) generating a chosen HLS+DASH stream, DRM and faults included, on demand, and (b) recording
what a specific player build did with it, run after run, while you tune it.

---
"beeframe": patch
---

On mediabunny fork 1.66.2-beta.820, its MXF reader release: D-10 audio read from MXF is PCM (it was AES3 framing read as PCM, four times its length for four channels), clip-wrapped sound comes in grouped packets, durations follow the index rate, and DNxHD and vendor MXF files open and name their codecs.

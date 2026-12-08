Browser-local Sherpa bilingual (Chinese + English) keyword detection assets.

Source: sherpa-onnx v1.12.20, commit 5ce3d6d93a5f4fe11657bf11a6bf3a022eeef22f (Apache-2.0).
Model: sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20, FP32 (Apache-2.0), downloaded on demand
from official ModelScope / GitHub Release with pinned SHA-256 verification into local cache.
Build: Emscripten 4.0.23, single-thread WASM SIMD, 128 MiB initial memory, dynamic MEMFS loading.
Local build changes are preserved in build.patch (exposes KeywordResult.score, FS, and
SherpaOnnxCreateKeywordStreamWithKeywords; removes bundled .data preload).
Pronunciations: bilingual Chinese ppinyin (pypinyin 0.55.0) + English ARPAbet (CMUdict g2p.dict)
validated against the zh-en-3M tokens.txt.

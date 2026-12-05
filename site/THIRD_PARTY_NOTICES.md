# Third-Party Notices & Acknowledgements

Apex Local Cut incorporates components and pre-trained models from third-party open-source projects. We gratefully acknowledge the authors and communities behind these projects:

---

### 1. EfficientSED (Sound Event Detection Model)
- **Project**: EfficientSED — Frame-Level Sound Event Detection via Knowledge Distillation (`fmn10+tf-256_advanced-kd-weak-strong`)
- **Repository**: [https://github.com/theMoro/EfficientSED](https://github.com/theMoro/EfficientSED)
- **Author**: Florian Schmid
- **License**: MIT License
- **Notice**:
```
MIT License

Copyright (c) 2024 Florian Schmid

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

- **Pre-trained Dataset Labels**: [AudioSet](https://research.google.com/audioset/) licensed under [Creative Commons Attribution 4.0 International (CC-BY-4.0)](https://creativecommons.org/licenses/by/4.0/).

---

### 2. Mediabunny
- **Project**: Pure TypeScript media toolkit for reading, writing, and converting video and audio files in the browser
- **Repository**: [https://github.com/Vanilagy/mediabunny](https://github.com/Vanilagy/mediabunny)
- **License**: Mozilla Public License 2.0 (MPL-2.0)
- **Notice**: Mediabunny is distributed under MPL-2.0. The original source code and licenses are available at the upstream repository.

---

### 3. ONNX Runtime Web
- **Project**: Cross-platform, high performance ML inferencing and training accelerator
- **Repository**: [https://github.com/microsoft/onnxruntime](https://github.com/microsoft/onnxruntime)
- **Copyright**: Copyright (c) Microsoft Corporation
- **License**: MIT License

---

### 4. apex_enemy_detect (Aim Review Enemy Detection Model)
- **Project**: `PSImera/apex_enemy_detect` — YOLOv8n (`apex_detect_v8n_v2.1`) quantized to ONNX INT8 for local Aim Review enemy/teammate localization
- **Repository**: [https://huggingface.co/PSImera/apex_enemy_detect](https://huggingface.co/PSImera/apex_enemy_detect)
- **Base Architecture**: [Ultralytics YOLOv8](https://github.com/ultralytics/ultralytics) (AGPL-3.0)
- **License**: MIT License (fine-tuned weights) / AGPL-3.0 (base architecture, compatible with Apex Local Cut's AGPL-3.0 license)

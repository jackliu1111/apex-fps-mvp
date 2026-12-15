import {uploadChunk} from "./relay-upload.mjs";
import {bindUploadWorker} from "./upload-pipeline.mjs";

bindUploadWorker(self, {uploadChunk});

import { blobToArrayBuffer } from './decode-strings.js';
import ByteCollector from './byte-collector.js';

const CHR_LF = 0x0a;

export default class PassThroughDecoder {
    constructor() {
        this.collector = new ByteCollector();
    }

    update(line) {
        this.collector.push(line);
        this.collector.pushByte(CHR_LF);
    }

    finalize() {
        return blobToArrayBuffer(this.collector.toBlob());
    }
}

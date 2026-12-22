const INITIAL_BLOCK_SIZE = 1024;
const MAX_BLOCK_SIZE = 100 * 1024;

// Copies body bytes into blocks. Keeping one entry per body line or per base64 unit let a
// small message of very short lines hold many times its own size in memory.
export default class ByteCollector {
    constructor() {
        this.chunks = [];
        this.block = null;
        this.blockPos = 0;
    }

    push(bytes) {
        let start = 0;
        while (start < bytes.length) {
            this.reserve();
            const count = Math.min(bytes.length - start, this.block.length - this.blockPos);
            this.block.set(bytes.subarray(start, start + count), this.blockPos);
            this.blockPos += count;
            start += count;
        }
    }

    pushByte(byte) {
        this.reserve();
        this.block[this.blockPos++] = byte;
    }

    reserve() {
        if (this.block && this.blockPos < this.block.length) {
            return;
        }
        let size = INITIAL_BLOCK_SIZE;
        if (this.block) {
            this.chunks.push(this.block);
            size = Math.min(this.block.length * 2, MAX_BLOCK_SIZE);
        }
        this.block = new Uint8Array(size);
        this.blockPos = 0;
    }

    toBlob() {
        const chunks = this.block ? [...this.chunks, this.block.subarray(0, this.blockPos)] : [];
        return new Blob(chunks, { type: 'application/octet-stream' });
    }
}

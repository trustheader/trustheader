"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var byte_collector_exports = {};
__export(byte_collector_exports, {
  default: () => ByteCollector
});
module.exports = __toCommonJS(byte_collector_exports);
const INITIAL_BLOCK_SIZE = 1024;
const MAX_BLOCK_SIZE = 100 * 1024;
class ByteCollector {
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
    return new Blob(chunks, { type: "application/octet-stream" });
  }
}
// Make default export work naturally with require()
if (module.exports.default) {
    var defaultExport = module.exports.default;
    var namedExports = {};
    for (var key in module.exports) {
        if (key !== 'default' && key !== '__esModule') {
            namedExports[key] = module.exports[key];
        }
    }
    module.exports = defaultExport;
    Object.assign(module.exports, namedExports);
    // Preserve __esModule and .default for bundler/transpiler interop
    Object.defineProperty(module.exports, '__esModule', { value: true });
    module.exports.default = defaultExport;
}

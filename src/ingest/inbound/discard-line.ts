/**
 * Count one opaque MIME line without retaining or decoding its bytes. A span contains no LF;
 * the caller bounds its length and checks both the wire and canonical line budgets.
 */
export class OpaquePartLine {
  #length = 0;
  #lastByte = -1;
  #canBeBoundary = true;
  #canonicalBytes = 0;
  #continuationBytes = 0;
  #scalarBytes = 0;
  #continuationMin = 0x80;
  #continuationMax = 0xbf;

  get length(): number {
    return this.#length;
  }

  get wireBytes(): number {
    return this.#length - (this.#lastByte === 13 ? 1 : 0);
  }

  get canBeBoundary(): boolean {
    return this.#canBeBoundary;
  }

  get canonicalBytes(): number {
    return this.#canonicalBytes - (this.#lastByte === 13 ? 1 : 0);
  }

  get completedCanonicalBytes(): number {
    // A truncated scalar emits one replacement at LF or EOF.
    return this.canonicalBytes + (this.#continuationBytes > 0 ? 3 : 0);
  }

  append(
    bytes: Uint8Array,
    view: DataView,
    start: number,
    end: number,
    boundary: Uint8Array,
  ): void {
    // Stop comparing as soon as this line cannot be the enclosing delimiter.
    for (let index = start; index < end && this.#canBeBoundary; index += 1) {
      const position = this.#length + index - start;
      const suffix = position - boundary.length;
      const byte = bytes[index];
      this.#canBeBoundary =
        suffix < 0
          ? byte === boundary[position]
          : suffix === 0
            ? byte === 45 || byte === 13
            : suffix === 1
              ? byte === 45 && (index === start ? this.#lastByte : bytes[index - 1]) === 45
              : suffix === 2 && byte === 13;
    }

    let index = start;
    if (this.#continuationBytes === 0) {
      // One native word load checks four ASCII bytes. No per-byte deadline,
      // delimiter or UTF-8 state updates on the usual base64 attachment path.
      while (index + 4 <= end && (view.getUint32(index) & 0x80808080) === 0) index += 4;
      while (index < end && (bytes[index] ?? 0) < 0x80) index += 1;
      this.#canonicalBytes += index - start;
    }
    for (; index < end; index += 1) this.#countByte(bytes[index] ?? 0);
    this.#length += end - start;
    this.#lastByte = bytes[end - 1] ?? -1;
  }

  /** Legacy non-fatal UTF-8 decoding followed by UTF-8 encoding, in byte counts only. */
  #countByte(byte: number): void {
    if (this.#continuationBytes > 0) {
      if (byte >= this.#continuationMin && byte <= this.#continuationMax) {
        this.#continuationMin = 0x80;
        this.#continuationMax = 0xbf;
        if (--this.#continuationBytes === 0) this.#canonicalBytes += this.#scalarBytes;
        return;
      }
      // Replace the invalid prefix; process its offending byte again as a new lead.
      this.#canonicalBytes += 3;
      this.#continuationBytes = 0;
    }
    this.#continuationMin = 0x80;
    this.#continuationMax = 0xbf;
    if (byte < 0x80) this.#canonicalBytes += 1;
    else if (byte >= 0xc2 && byte <= 0xdf) {
      this.#continuationBytes = 1;
      this.#scalarBytes = 2;
    } else if (byte >= 0xe0 && byte <= 0xef) {
      this.#continuationBytes = 2;
      this.#scalarBytes = 3;
      if (byte === 0xe0) this.#continuationMin = 0xa0;
      if (byte === 0xed) this.#continuationMax = 0x9f;
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      this.#continuationBytes = 3;
      this.#scalarBytes = 4;
      if (byte === 0xf0) this.#continuationMin = 0x90;
      if (byte === 0xf4) this.#continuationMax = 0x8f;
    } else this.#canonicalBytes += 3;
  }

  reset(): void {
    this.#length = 0;
    this.#lastByte = -1;
    this.#canBeBoundary = true;
    this.#canonicalBytes = 0;
    this.#continuationBytes = 0;
  }
}

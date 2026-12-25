const MASK_64 = 0xffff_ffff_ffff_ffffn;
const rotate = (value: bigint, shift: bigint): bigint => ((value << shift) | (value >> (64n - shift))) & MASK_64;

/**
 * SipHash-2-4 with the interface of the server's own class. Reading the hash also changes the state, so an update after
 * `digest` does not continue the hash of the whole input.
 */
export class SipHashStream {
  private state: [bigint, bigint, bigint, bigint] = [0x736f6d6570736575n, 0x646f72616e646f6dn, 0x6c7967656e657261n,
    0x7465646279746573n];
  private readonly word = Buffer.alloc(8);
  private length = 0;

  clone(): SipHashStream {
    const copy = new SipHashStream();
    copy.state = [...this.state];
    this.word.copy(copy.word);
    copy.length = this.length;
    return copy;
  }

  update(bytes: Uint8Array): this {
    for (const byte of bytes) {
      this.word[this.length & 7] = byte;
      this.length += 1;
      if ((this.length & 7) !== 0) continue;
      this.absorb();
      this.word.fill(0);
    }
    return this;
  }

  updateInteger(value: bigint): this {
    const bytes = Buffer.allocUnsafe(8);
    bytes.writeBigUInt64LE(value & MASK_64);
    return this.update(bytes);
  }

  digest(): bigint {
    this.word[7] = this.length & 0xff;
    this.absorb();
    this.state[2] ^= 0xffn;
    this.mix(4);
    return this.state[0] ^ this.state[1] ^ this.state[2] ^ this.state[3];
  }

  private absorb(): void {
    const word = this.word.readBigUInt64LE();
    this.state[3] ^= word;
    this.mix(2);
    this.state[0] ^= word;
  }

  private mix(rounds: number): void {
    let [a, b, c, d] = this.state;
    for (let round = 0; round < rounds; round += 1) {
      a = (a + b) & MASK_64; b = rotate(b, 13n) ^ a; a = rotate(a, 32n);
      c = (c + d) & MASK_64; d = rotate(d, 16n) ^ c;
      a = (a + d) & MASK_64; d = rotate(d, 21n) ^ a;
      c = (c + b) & MASK_64; b = rotate(b, 17n) ^ c; c = rotate(c, 32n);
    }
    this.state = [a, b, c, d];
  }
}

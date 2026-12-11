/** The last `limit` bytes of a stream, without copying the whole tail on every chunk.
 *  Chunks are kept as they arrive and only concatenated once the buffer passes twice the
 *  limit, so a stream of many small writes costs amortized O(1) per byte instead of O(limit). */
export class OutputTail {
  private chunks: Buffer[] = [];
  private size = 0;
  private readonly limit: number;
  constructor(limit: number) { this.limit = limit; }

  append(chunk: Buffer): void {
    // A single chunk bigger than the tail: keep only its end and drop everything before it.
    if (chunk.length >= this.limit) {
      this.chunks = [Buffer.from(chunk.subarray(-this.limit))];
      this.size = this.limit;
      return;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
    if (this.size <= this.limit * 2) return;
    this.chunks = [Buffer.concat(this.chunks).subarray(-this.limit)];
    this.size = this.limit;
  }

  bytes(): Buffer {
    const all = Buffer.concat(this.chunks);
    return all.length > this.limit ? all.subarray(-this.limit) : all;
  }
}

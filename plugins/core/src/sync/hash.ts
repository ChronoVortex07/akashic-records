export async function sha256Bytes(data: Uint8Array): Promise<string> {
  // Vault/API bytes are ArrayBuffer-backed. TS 6 defaults Uint8Array to ArrayBufferLike;
  // narrow the type without copying the view or losing its byte offset/length.
  const digest = await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

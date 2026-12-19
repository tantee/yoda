import { Socket } from 'node:net'

/**
 * A DICOM C-ECHO from the infra runner (O15: the only DICOM message a check ever sends to an archive that holds patient
 * data): associate with the archive's AE title for the Verification SOP class, send one C-ECHO-RQ, read its status,
 * release. No query, no retrieve, no data. Plain code, no dependency: the upper layer PDUs of PS3.8 §9.3 and the
 * command set of PS3.7 §9.3.5, in Implicit VR Little Endian.
 */

const VERIFICATION = '1.2.840.10008.1.1'
const APP_CONTEXT = '1.2.840.10008.3.1.1.1'
const IMPLICIT_LE = '1.2.840.10008.1.2'
/** A UUID-derived OID (2.25.x) naming this implementation. */
const IMPLEMENTATION_UID = '2.25.94461432876419587152637460817299137021'

const ae = (title: string) => Buffer.from(title.padEnd(16, ' ').slice(0, 16), 'ascii')
const u16 = (n: number) => {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(n)
  return b
}
const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
/** An item of an association PDU: type, reserved, 2-byte length, value. */
const item = (type: number, value: Buffer) => Buffer.concat([Buffer.from([type, 0]), u16(value.length), value])
const pdu = (type: number, body: Buffer) => Buffer.concat([Buffer.from([type, 0]), u32(body.length), body])
/** A UID value padded to an even length with a NUL, as DICOM wants. */
const uid = (u: string) => Buffer.from(u.length % 2 ? `${u}\0` : u, 'ascii')

export function associateRq(calledAe: string, callingAe: string): Buffer {
  const pc = item(0x20, Buffer.concat([Buffer.from([1, 0, 0, 0]), item(0x30, Buffer.from(VERIFICATION, 'ascii')), item(0x40, Buffer.from(IMPLICIT_LE, 'ascii'))]))
  const user = item(0x50, Buffer.concat([item(0x51, u32(16384)), item(0x52, Buffer.from(IMPLEMENTATION_UID, 'ascii')), item(0x55, Buffer.from('YODA', 'ascii'))]))
  const body = Buffer.concat([u16(1), u16(0), ae(calledAe), ae(callingAe), Buffer.alloc(32), item(0x10, Buffer.from(APP_CONTEXT, 'ascii')), pc, user])
  return pdu(0x01, body)
}

/** One element of group 0000 in Implicit VR Little Endian. */
function el(elem: number, value: Buffer): Buffer {
  const h = Buffer.alloc(8)
  h.writeUInt16LE(0x0000, 0)
  h.writeUInt16LE(elem, 2)
  h.writeUInt32LE(value.length, 4)
  return Buffer.concat([h, value])
}
const us = (n: number) => {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(n)
  return b
}

export function echoRq(messageId = 1): Buffer {
  const rest = Buffer.concat([el(0x0002, uid(VERIFICATION)), el(0x0100, us(0x0030)), el(0x0110, us(messageId)), el(0x0800, us(0x0101))])
  const ul = Buffer.alloc(4)
  ul.writeUInt32LE(rest.length)
  const command = Buffer.concat([el(0x0000, ul), rest])
  // PDV: length, presentation context 1, control header 0x03 (command, last fragment).
  const pdv = Buffer.concat([u32(command.length + 2), Buffer.from([1, 0x03]), command])
  return pdu(0x04, pdv)
}

/** The command elements of a P-DATA-TF (group 0000 only), by element number. */
export function commandElements(body: Buffer): Map<number, Buffer> {
  const out = new Map<number, Buffer>()
  let off = 0
  while (off + 6 <= body.length) {
    const len = body.readUInt32BE(off)
    const ctrl = body[off + 5]!
    const data = body.subarray(off + 6, off + 4 + len)
    if (ctrl & 0x01) {
      let p = 0
      while (p + 8 <= data.length) {
        const group = data.readUInt16LE(p)
        const elem = data.readUInt16LE(p + 2)
        const n = data.readUInt32LE(p + 4)
        if (group === 0) out.set(elem, data.subarray(p + 8, p + 8 + n))
        p += 8 + n
      }
    }
    off += 4 + len
  }
  return out
}

/** Reads whole PDUs from a socket. */
function pduReader(sock: Socket): () => Promise<{ type: number; body: Buffer }> {
  let buf = Buffer.alloc(0)
  let waiting: (() => void) | null = null
  let ended: Error | null = null
  sock.on('data', (d: Buffer) => {
    buf = Buffer.concat([buf, d])
    waiting?.()
  })
  const end = (e: Error) => {
    ended = e
    waiting?.()
  }
  sock.on('end', () => end(new Error('the archive closed the connection')))
  sock.on('error', (e) => end(e))
  return async () => {
    for (;;) {
      if (buf.length >= 6) {
        const len = buf.readUInt32BE(2)
        if (len > 1 << 20) throw new Error('PDU too large')
        if (buf.length >= 6 + len) {
          const type = buf[0]!
          const body = buf.subarray(6, 6 + len)
          buf = buf.subarray(6 + len)
          return { type, body }
        }
      }
      if (ended) throw ended
      await new Promise<void>((r) => (waiting = r))
      waiting = null
    }
  }
}

/** The result of the presentation context in an A-ASSOCIATE-AC (0: accepted). */
function pcResult(body: Buffer): number | null {
  let off = 68
  while (off + 4 <= body.length) {
    const type = body[off]!
    const len = body.readUInt16BE(off + 2)
    if (type === 0x21) return body[off + 4 + 2]!
    off += 4 + len
  }
  return null
}

export async function cEcho(o: { host: string; port: number; calledAe: string; callingAe: string; timeoutMs: number }): Promise<{ ok: boolean; detail: string }> {
  const sock = new Socket()
  const timer = setTimeout(() => sock.destroy(new Error('timed out')), o.timeoutMs)
  try {
    await new Promise<void>((resolve, reject) => {
      sock.once('error', reject)
      sock.connect(o.port, o.host, () => {
        sock.off('error', reject)
        resolve()
      })
    })
    const next = pduReader(sock)
    sock.write(associateRq(o.calledAe, o.callingAe))
    const ac = await next()
    if (ac.type === 0x03) return { ok: false, detail: `association rejected (result ${ac.body[1]}, source ${ac.body[2]}, reason ${ac.body[3]})` }
    if (ac.type !== 0x02) return { ok: false, detail: `unexpected answer to the association (PDU ${ac.type})` }
    const pc = pcResult(ac.body)
    if (pc !== 0) return { ok: false, detail: `verification not accepted (presentation context result ${pc ?? '?'})` }
    sock.write(echoRq())
    const rsp = await next()
    if (rsp.type !== 0x04) return { ok: false, detail: `unexpected answer to C-ECHO (PDU ${rsp.type})` }
    const els = commandElements(rsp.body)
    const field = els.get(0x0100)?.readUInt16LE(0)
    const status = els.get(0x0900)?.readUInt16LE(0)
    sock.write(pdu(0x05, Buffer.alloc(4)))
    await next().catch(() => undefined)
    if (field !== 0x8030) return { ok: false, detail: 'the answer is not a C-ECHO response' }
    return status === 0 ? { ok: true, detail: `C-ECHO ${o.callingAe} → ${o.calledAe}: success` } : { ok: false, detail: `C-ECHO status 0x${(status ?? 0xffff).toString(16).padStart(4, '0')}` }
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message.slice(0, 120) : 'failed' }
  } finally {
    clearTimeout(timer)
    sock.destroy()
  }
}

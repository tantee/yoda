import { z } from 'zod'

/**
 * Phase 3 parts of the server operations step catalogue (docs/design/2026-12-19-infra-ssh-operations.md §7.3, §11):
 * the shapes and rules of compose, database dump, storage, sshd and firewall steps. Each rule is checked when a plan
 * is proposed (core) and again on the infra runner before the step runs. The runner renders every command itself.
 */

// ---------------------------------------------------------------------------------------------------------------
// Compose
// ---------------------------------------------------------------------------------------------------------------

/** A compose file the steps may read and change: under /srv or /opt (the same rule as `config.test compose`). */
export const COMPOSE_FILE_RE = /^\/(srv|opt)\/.+\/(docker-)?compose(\.[a-z0-9-]+)?\.ya?ml$/
/** A compose file under /srv or /opt, never through `..` (security review of #214, N3). */
export const composeFileProblem = (p: string): string | null => (COMPOSE_FILE_RE.test(p) && !/(^|\/)\.\.?(\/|$)/.test(p) ? null : 'a compose file under /srv or /opt')

/** A compose service name. */
export const ServiceName = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/, 'a compose service name')

/**
 * A pinned image: `name:tag`, optionally `@sha256:<digest>`. No `latest` and no bare name: "up with the pinned image
 * versions" means the plan names the exact version it moves to.
 */
export const ImageRef = z
  .string()
  .trim()
  .max(300)
  .regex(/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?(:[0-9]{1,5})?(\/[a-z0-9]([a-z0-9._-]*[a-z0-9])?)*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}(@sha256:[a-f0-9]{64})?$/, 'a pinned image: name:tag, optionally @sha256:digest')
  .refine((r) => !/:latest(@|$)/.test(r), 'a pinned version, not latest')

/** Images of services that hold data: a compose upgrade of a stack with one of these needs a dump first (O10). */
export const DATA_IMAGE = /(^|\/)(postgres\w*|postgis|timescaledb|mysql|mariadb|percona|mongo|slapd|openldap|ldap|redis|valkey|elasticsearch|opensearch|influxdb|cockroach|clickhouse|db)([-_:@.]|$)/i
export const dataImage = (image: string) => DATA_IMAGE.test(image)

/** The dump engine a data image calls for (null: none known, the plan names it). */
export function dumpEngineOf(image: string): 'postgres' | 'mysql' | 'mariadb' | 'openldap' | null {
  if (/postgres|postgis|timescaledb/i.test(image)) return 'postgres'
  if (/mariadb/i.test(image)) return 'mariadb'
  if (/mysql|percona/i.test(image)) return 'mysql'
  if (/slapd|openldap|(^|\/)ldap/i.test(image)) return 'openldap'
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------------------------

/** Where storage is mounted and bound into containers: a new folder under /mnt, /srv or /data (never a system path). */
export const MOUNT_ROOT_RE = /^\/(mnt|srv|data)\/[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/
export const mountTargetProblem = (p: string): string | null => (MOUNT_ROOT_RE.test(p) && !p.split('/').some((s) => s === '..' || s === '.') ? null : 'a folder under /mnt, /srv or /data')

export const MountFsType = z.enum(['ext4', 'xfs', 'nfs', 'nfs4', 'cifs'])
export type MountFsType = z.infer<typeof MountFsType>
export const NETWORK_FS: readonly MountFsType[] = ['nfs', 'nfs4', 'cifs']

/**
 * Mount options the steps may set. `nofail` (and `_netdev` for network storage) are always added by the runner, so a
 * missing archive never stops a boot. Credentials never go in the options: a SMB login is a root-only file an admin
 * placed on the host (`credentialsFile`), which the runner checks exists and never reads.
 */
const MOUNT_OPTION_RE = /^(ro|rw|noatime|nodiratime|relatime|nosuid|nodev|noexec|hard|defaults|guest|seal|x-systemd\.automount|iocharset=utf8|vers=(3|3\.0|3\.1\.1|4|4\.0|4\.1|4\.2)|(timeo|retrans|rsize|wsize|actimeo|uid|gid|x-systemd\.mount-timeout)=\d{1,9}|(file_mode|dir_mode)=0[0-7]{3}|sec=(sys|krb5|krb5i|krb5p|ntlmssp|ntlmv2))$/
export const mountOptionProblem = (o: string): string | null => (MOUNT_OPTION_RE.test(o) ? null : `mount option not allowed: ${o.slice(0, 60)}`)

/** The source of a mount: a filesystem UUID, a disk by its stable id, an NFS export or a SMB share. */
export function mountSourceProblem(source: string, fstype: MountFsType): string | null {
  if (fstype === 'nfs' || fstype === 'nfs4') return /^[A-Za-z0-9.-]{1,253}:\/[A-Za-z0-9._@+/-]{0,400}$/.test(source) && !source.includes('..') ? null : 'an NFS export: host:/path'
  if (fstype === 'cifs') return /^\/\/[A-Za-z0-9.-]{1,253}\/[A-Za-z0-9._@+$-]{1,80}(\/[A-Za-z0-9._@+-]{1,80})*$/.test(source) ? null : 'a SMB share: //host/share'
  return /^UUID=[0-9a-fA-F-]{8,36}$/.test(source) || /^\/dev\/disk\/by-id\/[A-Za-z0-9._:+@-]{1,200}$/.test(source) ? null : 'UUID=<uuid> or /dev/disk/by-id/<id>'
}

/** A SMB credentials file the steps may name (never read): root's, under /etc/samba or /root. */
export const credentialsFileProblem = (p: string): string | null => (/^\/(etc\/samba|root)\/[A-Za-z0-9._-]{1,100}$/.test(p) ? null : 'a file under /etc/samba or /root')

/** A disk to format: by its stable id only (a /dev/sdX name can move between boots). */
export const DiskById = z.string().trim().regex(/^\/dev\/disk\/by-id\/[A-Za-z0-9._:+@-]{1,200}$/, 'a disk by its stable id: /dev/disk/by-id/…')
export const DiskSerial = z.string().trim().regex(/^[A-Za-z0-9._:-]{3,80}$/, "the disk's serial number")

// ---------------------------------------------------------------------------------------------------------------
// sshd (lock-out guard)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The sshd settings an `ssh.config` drop-in may set: hardening and access settings only. Settings that run programs,
 * read files or change which keys are trusted (`AuthorizedKeysCommand`, `AuthorizedKeysFile`, `TrustedUserCAKeys`,
 * `ForceCommand`, `Subsystem`, `Banner`, `Include`, `HostKey`, `ChrootDirectory`, `SetEnv`…) are refused: they would be
 * a way in, not a hardening. A change that locks the runner out is undone by the lock-out guard.
 */
const SSHD_ALLOWED = new Set(
  [
    'PermitRootLogin', 'PasswordAuthentication', 'KbdInteractiveAuthentication', 'ChallengeResponseAuthentication', 'PubkeyAuthentication',
    'PermitEmptyPasswords', 'MaxAuthTries', 'MaxSessions', 'MaxStartups', 'LoginGraceTime', 'ClientAliveInterval', 'ClientAliveCountMax',
    'X11Forwarding', 'AllowTcpForwarding', 'AllowAgentForwarding', 'AllowStreamLocalForwarding', 'PermitTunnel', 'GatewayPorts',
    'Ciphers', 'MACs', 'KexAlgorithms', 'HostKeyAlgorithms', 'PubkeyAcceptedAlgorithms', 'PubkeyAcceptedKeyTypes', 'CASignatureAlgorithms',
    'LogLevel', 'SyslogFacility', 'UseDNS', 'AllowUsers', 'AllowGroups', 'DenyUsers', 'DenyGroups', 'PrintMotd', 'PrintLastLog',
    'TCPKeepAlive', 'Compression', 'IgnoreRhosts', 'HostbasedAuthentication', 'StrictModes', 'PermitUserRC', 'DisableForwarding',
    'RekeyLimit', 'Match',
  ].map((d) => d.toLowerCase()),
)
/** Problems of an sshd drop-in (empty: fine). Comments and blank lines are ignored. */
export function sshdConfigProblems(block: string): string[] {
  const out: string[] = []
  for (const raw of block.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^([A-Za-z][A-Za-z0-9]*)(\s*=\s*|\s+)(.+)$/.exec(line)
    if (!m) {
      out.push(`not a setting: ${line.slice(0, 60)}`)
      continue
    }
    const name = m[1]!.toLowerCase()
    if (!SSHD_ALLOWED.has(name)) out.push(`setting not allowed: ${m[1]}`)
    else if (/[`$\\]|["']/.test(m[3]!)) out.push(`quotes, $ or backslashes not allowed in ${m[1]}`)
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Firewall (ufw)
// ---------------------------------------------------------------------------------------------------------------

const Cidr = z.string().trim().regex(/^(\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?|[0-9a-fA-F:]{2,39}(\/\d{1,3})?)$/, 'an IP address or network (CIDR)')
export const UfwRule = z
  .object({
    action: z.enum(['allow', 'deny', 'reject', 'limit']),
    port: z.union([z.number().int().min(1).max(65535), z.string().regex(/^\d{1,5}:\d{1,5}$/, 'a port range a:b')]),
    proto: z.enum(['tcp', 'udp']).default('tcp'),
    from: Cidr.optional(),
    /** Remove this rule instead of adding it. */
    delete: z.boolean().default(false),
  })
  .strict()
export type UfwRule = z.infer<typeof UfwRule>

const portRange = (p: UfwRule['port']): [number, number] => (typeof p === 'number' ? [p, p] : (p.split(':').map(Number) as [number, number]))

/** Problems of a ufw rule list for a host whose SSH port is `sshPort` (empty: fine). */
export function ufwRuleProblems(rules: readonly UfwRule[], sshPort?: number): string[] {
  const out: string[] = []
  for (const r of rules) {
    const [a, b] = portRange(r.port)
    if (a > b || b > 65535) out.push(`bad port range ${String(r.port)}`)
    // Closing or limiting the port the runner logs in on, or deleting an allow for it, is refused outright; the guard
    // also undoes anything that still locks the runner out.
    if (sshPort !== undefined && a <= sshPort && sshPort <= b && r.proto === 'tcp' && (r.action !== 'allow' ? !r.delete : r.delete)) out.push(`the rule would close the SSH port ${sshPort}`)
  }
  return out
}

/** The ufw command for a rule (the runner's rendering; tests compare with it). */
export function ufwCommand(r: UfwRule): string {
  const port = typeof r.port === 'number' ? String(r.port) : r.port
  return `ufw ${r.delete ? 'delete ' : ''}${r.action} proto ${r.proto} from ${r.from ?? 'any'} to any port ${port}`
}

// ---------------------------------------------------------------------------------------------------------------
// Patient-data hosts (O15)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Why a free command would read, move or delete imaging data or patient records (the reason shown; a patient-data host
 * refuses every free command, security review of #214, M3): DICOM
 * queries and retrieves, the archive's study and patient REST resources, and any command that names an archive path
 * (listing, reading, moving or deleting under it alike: file names there are study and instance UIDs).
 */
const PATIENT_DATA_COMMAND = /\b(findscu|getscu|movescu|storescu|dcmqr|dcmsend|dcmdump|dcm2\w+|qido|wado|stow|stud(y|ies)|series|instances?|patient\w*|person_name|mwlitems?|psql|pg_dump\w*|mysql\w*|mariadb\w*|sqlplus|mongo\w*)\b|\/rs\/|\/(storage|archive|fs\d+|dicom|pacs[\w-]*)(\/|\b)/i
export const patientDataCommandProblem = (c: string): string | null => (PATIENT_DATA_COMMAND.test(c) ? 'reads, moves or deletes imaging data on a patient-data host' : null)

/** Checks a patient-data host may run after a change (O15): service health, C-ECHO and the archive's version only. */
export const PATIENT_DATA_CHECKS = ['service.active', 'no-new-failed-units', 'port.listening', 'compose.healthy', 'dicom.echo', 'dcm4chee.version', 'tls.minimum'] as const

// ---------------------------------------------------------------------------------------------------------------
// dcm4chee
// ---------------------------------------------------------------------------------------------------------------

export const DicomAeTitle = z.string().trim().regex(/^[A-Za-z0-9_.-]{1,16}$/, 'a DICOM AE title (up to 16 letters, digits, _ . -)')
export const Dcm4cheeDevice = z.string().trim().regex(/^[A-Za-z0-9_.-]{1,64}$/).default('dcm4chee-arc')
export const StorageId = z.string().trim().regex(/^[A-Za-z0-9_.-]{1,64}$/, 'a storage id (letters, digits, _ . -)')
/** A folder inside the archive container (where a mounted archive storage is bound). */
export const ContainerPath = z
  .string()
  .trim()
  .regex(/^\/[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/, 'an absolute folder in the container')
  .refine((p) => !p.split('/').some((s) => s === '..' || s === '.') && !/^\/(proc|sys|dev|etc|bin|sbin|lib|lib64|usr|boot|root|run|var\/run)(\/|$)/.test(p), 'not a system folder')

/** What the dcm4chee device configuration says, as the steps and facts keep it: ids and paths, never anything else. */
export type Dcm4cheeStorage = { id: string; uri: string }

/** Storage entries of a dcm4chee device JSON (`dcmDevice.dcmArchiveDevice.dcmStorage`). */
export function dcm4cheeStorages(device: unknown): Dcm4cheeStorage[] {
  const list = (device as { dcmDevice?: { dcmArchiveDevice?: { dcmStorage?: unknown } } })?.dcmDevice?.dcmArchiveDevice?.dcmStorage
  if (!Array.isArray(list)) return []
  return list.filter((s): s is Record<string, unknown> => !!s && typeof s === 'object').map((s) => ({ id: String(s.dcmStorageID ?? ''), uri: String(s.dcmURI ?? '') }))
}

/** The object storage ids an AE writes to (`dicomNetworkAE[].dcmNetworkAE.dcmArchiveNetworkAE.dcmObjectStorageID`). */
export function dcm4cheeWriteStorage(device: unknown, aeTitle: string): string[] | null {
  const aes = (device as { dicomNetworkAE?: unknown })?.dicomNetworkAE
  if (!Array.isArray(aes)) return null
  const ae = aes.find((a) => (a as { dicomAETitle?: string })?.dicomAETitle === aeTitle) as { dcmNetworkAE?: { dcmArchiveNetworkAE?: { dcmObjectStorageID?: unknown } } } | undefined
  const ids = ae?.dcmNetworkAE?.dcmArchiveNetworkAE?.dcmObjectStorageID
  return Array.isArray(ids) ? ids.map(String) : ae ? [] : null
}

/**
 * The device JSON with one storage added (and, if asked, made the AE's write storage), or why not. Nothing is ever
 * removed or changed but the AE's write storage list: the runner checks that every storage entry is still there,
 * unchanged, before it sends the new configuration (O15: studies are never moved or deleted).
 */
export function dcm4cheeAddStorage(device: unknown, opts: { storageId: string; path: string; aeTitle: string; writeStorage: boolean }): { ok: true; device: Record<string, unknown> } | { ok: false; why: string } {
  if (!device || typeof device !== 'object') return { ok: false, why: 'not a device configuration' }
  const next = structuredClone(device) as Record<string, any>
  const arc = next.dcmDevice?.dcmArchiveDevice
  if (!arc || typeof arc !== 'object') return { ok: false, why: 'the device has no archive configuration' }
  const storages: Record<string, unknown>[] = Array.isArray(arc.dcmStorage) ? arc.dcmStorage : []
  if (storages.some((s) => s.dcmStorageID === opts.storageId)) return { ok: false, why: `storage ${opts.storageId} already exists` }
  const uri = `file://${opts.path.replace(/\/+$/, '')}/`
  if (storages.some((s) => String(s.dcmURI ?? '').replace(/\/+$/, '') === uri.replace(/\/+$/, ''))) return { ok: false, why: 'a storage already uses this folder' }
  // Copy the settings of an existing file storage (path format, digest, availability), never its id or folder.
  const like = storages.find((s) => String(s.dcmURI ?? '').startsWith('file:'))
  const copy: Record<string, unknown> = {}
  for (const k of ['dcmDigestAlgorithm', 'dcmInstanceAvailability', 'dcmStoragePathFormat', 'dcmCheckMountFilePath', 'dcmReadOnly'] as const) if (like && like[k] !== undefined) copy[k] = like[k]
  copy.dcmReadOnly = false
  arc.dcmStorage = [...storages, { ...copy, dcmStorageID: opts.storageId, dcmURI: uri }]
  if (opts.writeStorage) {
    const aes: any[] = Array.isArray(next.dicomNetworkAE) ? next.dicomNetworkAE : []
    const ae = aes.find((a) => a?.dicomAETitle === opts.aeTitle)
    if (!ae) return { ok: false, why: `no AE ${opts.aeTitle} on the device` }
    ae.dcmNetworkAE ??= {}
    ae.dcmNetworkAE.dcmArchiveNetworkAE ??= {}
    ae.dcmNetworkAE.dcmArchiveNetworkAE.dcmObjectStorageID = [opts.storageId]
  }
  return { ok: true, device: next }
}

/** Every storage entry of `before` is in `after`, unchanged (the runner's check before it sends a configuration). */
export function dcm4cheeKeepsStorages(before: unknown, after: unknown): boolean {
  const get = (d: unknown) => ((d as any)?.dcmDevice?.dcmArchiveDevice?.dcmStorage ?? []) as unknown[]
  const a = get(after).map((s) => JSON.stringify(s))
  return get(before).every((s) => a.includes(JSON.stringify(s)))
}

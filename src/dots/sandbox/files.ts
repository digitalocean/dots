/**
 * Files in a sandbox: `/v2/sandboxes/{id}/files`.
 *
 * The JSON calls (list, info, exists, make-directory, move, remove) go through
 * the generated client. File content moves with two methods, `upload` and
 * `download`, which use the staged transfer routes: the bytes go to and from
 * DigitalOcean Spaces through presigned URLs, so a file of up to 50 GiB is
 * streamed from and to disk and never held in memory (see `fileTransfers.ts`).
 *
 * ```ts
 * await sandbox.files.upload("/workspace/data.bin", "data.bin"); // a string is a local path
 * await sandbox.files.upload("/workspace/hello.txt", new TextEncoder().encode("Hello\n"));
 * await sandbox.files.download("/workspace/data.bin", "copy.bin");
 * for (const entry of await sandbox.files.list("/workspace")) console.log(entry.type, entry.path, entry.size);
 * await sandbox.files.remove("/workspace/hello.txt");
 * ```
 */

import {
    File_entry_typeObject,
    type File_entry as FileEntryModel,
} from "../models/index.js";
import { rejectUnknownOptions, type Connection } from "./config.js";
import { call, required, SandboxError } from "./errors.js";
import {
    downloadFile,
    uploadFile,
    type FileDownloadOptions,
    type FileUploadOptions,
} from "./fileTransfers.js";
import type { FileDestination, FileSource, FileTransferResult } from "./transfers.js";

/** What a file system entry is. */
export type FileEntryType = "file" | "directory" | "symlink" | "unspecified";

/** A file, directory or symlink in a sandbox. */
export interface FileEntry {
    /** The base name. */
    name: string;
    type: FileEntryType;
    /** The absolute path in the sandbox. */
    path: string;
    /** The size in bytes. */
    size: number;
    /** The Unix mode bits, such as `420` (`0644`). */
    mode: number;
    /** The permissions in `ls` form, such as `-rw-r--r--`. */
    permissions?: string;
    owner?: string;
    group?: string;
    modifiedTime?: Date;
    /** Where a symlink points. Set only for symlinks. */
    symlinkTarget?: string;
}

/** Options for {@link Files.list}. */
export interface FileListOptions {
    /** How many levels to list. `1`, the default, lists the directory's own entries; `2` adds its subdirectories' entries, and so on. */
    depth?: number;
}

/** The outcome of {@link Files.makeDir}. */
export interface MakeDirResult {
    /** False when the directory already existed. */
    created: boolean;
    entry: FileEntry;
}

const UPLOAD_KEYS = ["isArchive", "concurrency", "onProgress", "signal"];
const DOWNLOAD_KEYS = ["asArchive", "onProgress", "signal"];
const LIST_KEYS = ["depth"];

const TYPES: Record<string, FileEntryType> = {
    [File_entry_typeObject.FILE_ENTRY_TYPE_FILE]: "file",
    [File_entry_typeObject.FILE_ENTRY_TYPE_DIRECTORY]: "directory",
    [File_entry_typeObject.FILE_ENTRY_TYPE_SYMLINK]: "symlink",
};

/** Converts the API's entry. Fields equal to zero or empty are omitted by the API, so they default here. */
export function toFileEntry(m: FileEntryModel | null | undefined): FileEntry {
    if (!m) throw new SandboxError("the API response did not include the file entry");
    return {
        name: m.name ?? "",
        type: (m.type && TYPES[m.type]) || "unspecified",
        path: m.path ?? "",
        size: toNumber(m.size),
        mode: m.mode ?? 0,
        permissions: m.permissions || undefined,
        owner: m.owner || undefined,
        group: m.group || undefined,
        modifiedTime: m.modifiedTime ?? undefined,
        symlinkTarget: m.symlinkTarget || undefined,
    };
}

function toNumber(value: string | number | null | undefined): number {
    const n = Number(value ?? 0);
    return Number.isFinite(n) ? n : 0;
}

function requirePath(path: string, where: string, name = "path"): string {
    if (typeof path !== "string" || !path.trim()) throw new SandboxError(`${where}: \`${name}\` is required`);
    return path;
}

/** Moves files in and out of one sandbox, and manages them. */
export class Files {
    /** @internal */
    constructor(
        private readonly conn: Connection,
        private readonly sandboxId: string,
    ) {}

    private get item() {
        return this.conn.client.v2.sandboxes.bySandbox_id(this.sandboxId).files;
    }

    /**
     * Uploads a file of up to 50 GiB into the sandbox at `path`, replacing any
     * file there. Starts the transfer, sends the file to Spaces in parts,
     * commits it, and waits until the sandbox has it. If anything fails after
     * the transfer started, it is canceled and the error carries `transferId`.
     *
     * `source` is a local path (a `string`, never the content: encode text
     * with `new TextEncoder().encode(text)`), a `Uint8Array`, an `ArrayBuffer`
     * or a `Blob`. With `isArchive`, `source` is a tar and `path` is the
     * directory it is extracted into.
     */
    async upload(path: string, source: FileSource, opts: FileUploadOptions = {}): Promise<FileTransferResult> {
        rejectUnknownOptions(opts, UPLOAD_KEYS, "files.upload");
        return uploadFile(this.conn, this.sandboxId, requirePath(path, "files.upload"), source, opts);
    }

    /**
     * Downloads a file of up to 50 GiB from the sandbox. Starts the transfer,
     * waits until the sandbox has staged the file, then streams it from Spaces
     * to `dest` while checking its SHA-256. A failed download leaves no
     * partial file behind. Throws `NotFoundError` when `path` does not exist.
     *
     * `dest` is a local path (written to a `.part` file next to it and renamed
     * into place when the download is complete and checked), a Node `Writable`
     * or a web `WritableStream` (left open). With `asArchive`, `path` is
     * downloaded as a tar, which a directory requires.
     */
    async download(path: string, dest: FileDestination, opts: FileDownloadOptions = {}): Promise<FileTransferResult> {
        rejectUnknownOptions(opts, DOWNLOAD_KEYS, "files.download");
        return downloadFile(this.conn, this.sandboxId, requirePath(path, "files.download"), dest, opts);
    }

    /** Lists a directory. Symlinks are listed, not followed. */
    async list(path: string, opts: FileListOptions = {}): Promise<FileEntry[]> {
        rejectUnknownOptions(opts, LIST_KEYS, "files.list");
        requirePath(path, "files.list");
        if (opts.depth !== undefined && !(Number.isInteger(opts.depth) && opts.depth >= 0)) {
            throw new SandboxError("files.list: `depth` must be a non-negative integer");
        }
        const res = await call(() => this.item.list.get({ queryParameters: { path, depth: opts.depth } }));
        return (res?.entries ?? []).map(toFileEntry);
    }

    /** Reads the metadata of a file, directory or symlink. Throws `NotFoundError` when nothing is at `path`. */
    async getInfo(path: string): Promise<FileEntry> {
        requirePath(path, "files.getInfo");
        const res = await call(() => this.item.info.get({ queryParameters: { path } }));
        return toFileEntry(required(res, "the file entry").entry);
    }

    /** True when a file, directory or symlink is at `path`. */
    async exists(path: string): Promise<boolean> {
        requirePath(path, "files.exists");
        const res = await call(() => this.item.exists.get({ queryParameters: { path } }));
        return res?.exists === true;
    }

    /** Creates a directory and any missing parents. `created` is false when it already existed. */
    async makeDir(path: string): Promise<MakeDirResult> {
        requirePath(path, "files.makeDir");
        const res = await call(() => this.item.makeDirectory.post({ path }));
        return { created: res?.created === true, entry: toFileEntry(required(res, "the directory entry").entry) };
    }

    /**
     * Moves or renames a file, directory or symlink. Missing parents of the
     * destination are created, and a file at the destination is replaced.
     */
    async move(source: string, destination: string): Promise<FileEntry> {
        requirePath(source, "files.move", "source");
        requirePath(destination, "files.move", "destination");
        const res = await call(() => this.item.move.post({ source, destination }));
        return toFileEntry(required(res, "the moved entry").entry);
    }

    /** Removes a file, or a directory with everything in it. A missing path is not an error. */
    async remove(path: string): Promise<void> {
        requirePath(path, "files.remove");
        await call(() => this.item.remove.post({ path }));
    }
}

export type { FileDestination, FileSource, FileTransferResult } from "./transfers.js";
export type { FileDownloadOptions, FileUploadOptions } from "./fileTransfers.js";

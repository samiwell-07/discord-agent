import { type MessageAttachment, MessageAttachmentKind } from "@microsoft/agent-host-protocol";
import { UserError } from "./projects.ts";

const MAX_MB = 8;
const DOWNLOAD_TIMEOUT_MS = 60_000;

export interface DiscordFile {
  name: string;
  size: number;
  url: string;
  contentType: string | null;
}

/** Downloads files sent in Discord. VS Code keeps its own copy, so nothing is saved in the project. */
export async function downloadFiles(files: readonly DiscordFile[]): Promise<MessageAttachment[]> {
  const total = files.reduce((sum, { size }) => sum + size, 0);
  if (total > MAX_MB * 1024 * 1024) {
    throw new UserError(`Files can be up to ${MAX_MB} MB in total. These are ${(total / 1024 / 1024).toFixed(1)} MB.`);
  }
  return Promise.all(
    files.map(async ({ name, url, contentType }): Promise<MessageAttachment> => {
      const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!response.ok) throw new UserError(`${name} could not be downloaded from Discord. Try sending it again.`);
      return {
        type: MessageAttachmentKind.EmbeddedResource,
        label: name,
        contentType: contentType?.split(";")[0] || "application/octet-stream",
        data: Buffer.from(await response.arrayBuffer()).toString("base64"),
      };
    }),
  );
}

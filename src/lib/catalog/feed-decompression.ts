
import { gunzipSync } from "node:zlib";
import { Buffer } from "node:buffer";
import * as yauzl from "yauzl";

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 1000;

type FeedFileFormat = "CSV" | "TSV" | "XML" | "JSON";

type DecompressedFeed = {
  buffer: Buffer;
  compression: "NONE" | "ZIP" | "GZIP";
  filename?: string;
};

function isZip(buffer: Buffer): boolean {
  if (buffer.length < 4) {
    return false;
  }

  return (
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (
      (buffer[2] === 0x03 && buffer[3] === 0x04) ||
      (buffer[2] === 0x05 && buffer[3] === 0x06) ||
      (buffer[2] === 0x07 && buffer[3] === 0x08)
    )
  );
}

function isGzip(buffer: Buffer): boolean {
  return (
    buffer.length >= 2 &&
    buffer[0] === 0x1f &&
    buffer[1] === 0x8b
  );
}

function getExpectedExtension(
  format: FeedFileFormat
): string {
  return `.${format.toLowerCase()}`;
}

function isMetadataFile(filename: string): boolean {
  return filename
    .split("/")
    .some(
      (part) =>
        part === "__MACOSX" ||
        part.startsWith(".")
    );
}

function extractZip(
  buffer: Buffer,
  format: FeedFileFormat
): Promise<DecompressedFeed> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(
      buffer,
      {
        lazyEntries: true,
        autoClose: false,
        validateEntrySizes: true,
        strictFileNames: true,
      },
      (openError, zipfile) => {
        if (openError || !zipfile) {
          reject(
            openError ??
              new Error("Impossible d'ouvrir l'archive ZIP.")
          );
          return;
        }

        let settled = false;
        let selectedEntry: yauzl.Entry | undefined;
        let extractedBytes = 0;

        const expectedExtension =
          getExpectedExtension(format);

        const chunks: Buffer[] = [];

        function fail(error: Error): void {
          if (settled) return;

          settled = true;
          zipfile.close();
          reject(error);
        }

        function succeed(
          result: DecompressedFeed
        ): void {
          if (settled) return;

          settled = true;
          zipfile.close();
          resolve(result);
        }

        zipfile.on("error", fail);

        if (zipfile.entryCount > MAX_ZIP_ENTRIES) {
          fail(
            new Error(
              "L'archive ZIP contient trop de fichiers."
            )
          );
          return;
        }

        zipfile.on("entry", (entry: yauzl.Entry) => {
          if (settled) return;

          const filename = entry.fileName;

          if (
            filename.endsWith("/") ||
            isMetadataFile(filename) ||
            !filename
              .toLowerCase()
              .endsWith(expectedExtension)
          ) {
            zipfile.readEntry();
            return;
          }

          if (selectedEntry) {
            fail(
              new Error(
                `Plusieurs fichiers ${format} ont été ` +
                "trouvés dans l'archive ZIP."
              )
            );
            return;
          }

          if ((entry.generalPurposeBitFlag & 1) !== 0) {
            fail(
              new Error(
                "Les archives ZIP chiffrées ne sont pas prises en charge."
              )
            );
            return;
          }

          if (
            entry.uncompressedSize >
            MAX_EXTRACTED_BYTES
          ) {
            fail(
              new Error(
                "Le fichier extrait dépasse la taille maximale autorisée."
              )
            );
            return;
          }

          selectedEntry = entry;

          zipfile.openReadStream(
            entry,
            (streamError, stream) => {
              if (streamError || !stream) {
                fail(
                  streamError ??
                    new Error(
                      "Impossible de lire le fichier ZIP."
                    )
                );
                return;
              }

              stream.on("error", fail);

              stream.on("data", (chunk: Buffer) => {
                if (settled) return;

                extractedBytes += chunk.length;

                if (
                  extractedBytes > MAX_EXTRACTED_BYTES
                ) {
                  stream.destroy();

                  fail(
                    new Error(
                      "Limite de décompression ZIP dépassée."
                    )
                  );

                  return;
                }

                chunks.push(chunk);
              });

              stream.on("end", () => {
                if (!settled) {
                  zipfile.readEntry();
                }
              });
            }
          );
        });

        zipfile.on("end", () => {
          if (settled) return;

          if (!selectedEntry) {
            fail(
              new Error(
                `Aucun fichier ${format} trouvé dans l'archive ZIP.`
              )
            );
            return;
          }

          if (extractedBytes === 0) {
            fail(
              new Error(
                "Le fichier extrait de l'archive ZIP est vide."
              )
            );
            return;
          }

          succeed({
            buffer: Buffer.concat(
              chunks,
              extractedBytes
            ),
            compression: "ZIP",
            filename:
              selectedEntry.fileName.split("/").pop(),
          });
        });

        zipfile.readEntry();
      }
    );
  });
}

export async function decompressFeed(
  input: ArrayBuffer,
  format: FeedFileFormat
): Promise<DecompressedFeed> {
  const buffer = Buffer.from(input);

  if (buffer.length === 0) {
    throw new Error(
      "Le flux catalogue téléchargé est vide."
    );
  }

  if (isZip(buffer) || isGzip(buffer)) {
    if (buffer.length > MAX_ARCHIVE_BYTES) {
      throw new Error(
        "L'archive dépasse la taille maximale autorisée."
      );
    }
  }

  if (isZip(buffer)) {
    return extractZip(buffer, format);
  }

  if (isGzip(buffer)) {
    const extracted = gunzipSync(buffer, {
      maxOutputLength: MAX_EXTRACTED_BYTES,
    });

    if (extracted.length === 0) {
      throw new Error(
        "Le fichier GZIP décompressé est vide."
      );
    }

    return {
      buffer: extracted,
      compression: "GZIP",
    };
  }

  return {
    buffer,
    compression: "NONE",
  };
}

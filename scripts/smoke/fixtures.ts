// What the smoke run publishes and sends: unique per run, so two runs never meet.

export const RUN = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
export const TITLE = `smoke ${new Date().toISOString()} ${RUN}`;
export const MARKER = `kartka-smoke-${RUN}`;
export const MARKER_V2 = `kartka-smoke-v2-${RUN}`;
export const PERSON = "smoke";
export const PAGE_HEAD = '<!doctype html>\n<html lang="en">\n<head>';
export const PAGE =
  `${PAGE_HEAD}<meta charset="utf-8"><title>kartka smoke</title></head>\n` +
  `<body><p id="marker">${MARKER}</p></body>\n</html>\n`;
/** 1x1 grey+alpha PNG, 68 bytes, valid CRCs: uploaded by a person, and published as an agent's binary file. */
export const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
export const PNG = Uint8Array.from(Buffer.from(PNG_B64, "base64"));
/** The agent's binary file in the publish. */
export const DOT = "dot.png";
/**
 * A second page with an image from another site, written with "&amp;" as markup often is. Not index.html, whose
 * checks expect a bare rt tag. A public avatar, so the proxy fetches something that stays put.
 */
export const PICS = "pics.html";
export const OUTSIDE_IMAGE = "https://avatars.githubusercontent.com/u/9919?s=40&v=4";
export const PICS_PAGE =
  `<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>kartka smoke images</title></head>\n` +
  `<body><img src="${OUTSIDE_IMAGE.replace("&", "&amp;")}" alt=""><a href="${OUTSIDE_IMAGE}">link</a></body>\n</html>\n`;
/**
 * An agent's photo, 445 bytes: a JPEG whose Exif holds a camera make, model and a GPS position, Orientation 6, and
 * XMP; every one of those values contains "SECRET". Built from apps/core/test/media/fixtures.ts (GPS_JPEG in
 * apps/core/test/e2e/uploads.test.ts). The server must store it without them but with the orientation.
 */
export const GPS_JPEG = Uint8Array.from(
  Buffer.from(
    "/9j/4AAQSkZJRgABAgAAAQABAAD/4QDmRXhpZgAATU0AKgAAAAgABAEPAAIAAAAMAAAAPgEQAAIAAAANAAAASgESAAMAAAABAAYAAIglAAQAAAABAAAAWAAAAABNQUtFLVNFQ1JFVABNT0RFTC1TRUNSRVQAAAAFAAEAAgAAAAJOAAAAAAIABQAAAAMAAACaAAMAAgAAAAJFAAAAAAQABQAAAAMAAACyABwABwAAABMAAADKAAAAAAAAADAAAAABAAAAKQAAAAEAAAAAAAAAAQAAABUAAAABAAAANgAAAAEAAAAAAAAAAUFTQ0lJAAAAU0VDUkVULUFSRUEA/+EAQGh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC8APHg6eG1wbWV0YT5TRUNSRVQtWE1QPC94OnhtcG1ldGE+/9sAQwABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB/8AACwgAAQABAQERAP/EABMAAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwASNP8AVv/QeJr//wD/2Q==",
    "base64",
  ),
);
/** The Orientation-only Exif (big-endian, value 6) the cleaner writes in place of the camera's. */
export const ORIENTATION_EXIF = Buffer.from(
  "ffe100224578696600004d4d002a00000008000101120003000000010006000000000000",
  "hex",
);
export const PHOTO = "photos/gps.jpg";
export const DOC_MCP = "smoke/mcp";
export const DOC_PAGE = "smoke/page";
/** Links between cards (4.11): a target page that opts in with the reach meta, and the source page that links to it. */
export const MARKER_TARGET = `kartka-smoke-target-${RUN}`;
export const REACH_META = '<meta name="kartka-reach" content="view">';
export function followPage(title: string, body: string, head = ""): string {
  return (
    `${PAGE_HEAD}<meta charset="utf-8"><title>${title}</title>` +
    `<meta name="description" content="A kartka smoke test page.">${head}</head>\n<body>${body}</body>\n</html>\n`
  );
}

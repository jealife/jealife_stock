import { inflateSync } from "node:zlib";
import { getCloudflareContext } from "@opennextjs/cloudflare";

/**
 * Lecture d'images côté serveur sur Cloudflare Workers, où `sharp` (module
 * natif) ne tourne pas. Le décodage et le redimensionnement sont faits par
 * la liaison Cloudflare Images (`IMAGES` dans wrangler.jsonc), hors du temps
 * de calcul du Worker ; il ne reste ici qu'à lire quelques pixels.
 *
 * Offre gratuite : 5 000 transformations uniques par mois, `info()` est
 * gratuit. Au-delà, Cloudflare répond par une erreur 9422 jusqu'au mois
 * suivant (aucune facturation).
 */

// Cloudflare Images refuse les fichiers au-delà de 20 Mo.
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;

function imagesBinding() {
    const binding = getCloudflareContext().env.IMAGES;
    if (!binding) throw new Error("Liaison Cloudflare Images (IMAGES) absente.");
    return binding;
}

const asStream = (buffer) => new Blob([buffer]).stream();

/** Largeur, hauteur et format d'une image encodée. */
export async function imageInfo(buffer) {
    if (buffer.length > MAX_IMAGE_INPUT_BYTES) throw new Error("Image trop lourde pour Cloudflare Images.");
    const info = await imagesBinding().info(asStream(buffer));
    if (!info?.width || !info?.height) throw new Error("Image illisible.");
    return { width: info.width, height: info.height, format: info.format };
}

async function transformed(buffer, transform, output) {
    if (buffer.length > MAX_IMAGE_INPUT_BYTES) throw new Error("Image trop lourde pour Cloudflare Images.");
    const result = await imagesBinding().input(asStream(buffer)).transform(transform).output(output);
    return new Uint8Array(await result.response().arrayBuffer());
}

/**
 * dHash 64 bits : 9×8 en niveaux de gris, un bit par comparaison de deux
 * pixels adjacents sur chaque ligne. `rotate` (90, 180, 270) sert à
 * comparer un original dont l'orientation EXIF n'aurait pas été appliquée.
 */
export async function computeDHash(buffer, { rotate = 0 } = {}) {
    const transform = { width: 9, height: 8, fit: "squeeze" };
    if (rotate) transform.rotate = rotate;
    const png = decodePng(await transformed(buffer, transform, { format: "image/png" }));
    const grey = toGrey(png);
    if (png.width !== 9 || png.height !== 8) throw new Error("Réduction 9×8 inattendue.");

    let hash = 0n;
    for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 8; col++) {
            hash <<= 1n;
            if (grey[row * 9 + col] < grey[row * 9 + col + 1]) hash |= 1n;
        }
    }
    return hash.toString(16).padStart(16, "0");
}

/** Aperçu flou (16 px de côté au plus) sous forme d'adresse data:. */
export async function blurDataURL(buffer) {
    const jpeg = await transformed(
        buffer,
        { width: 16, height: 16, fit: "scale-down" },
        { format: "image/jpeg", quality: 50 }
    );
    return `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;
}

// ---------------------------------------------------------------------------
// Décodage PNG minimal (8 bits ou palette, non entrelacé) : de quoi lire les
// 72 pixels d'un dHash sans dépendance.
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function decodePng(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 8;
    let colorType = 0;
    let palette = null;
    const idat = [];

    while (offset < bytes.length) {
        const length = view.getUint32(offset);
        const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
        const data = bytes.subarray(offset + 8, offset + 8 + length);
        if (type === "IHDR") {
            width = view.getUint32(offset + 8);
            height = view.getUint32(offset + 12);
            bitDepth = data[8];
            colorType = data[9];
            if (data[12] !== 0) throw new Error("PNG entrelacé non pris en charge.");
        } else if (type === "PLTE") {
            palette = data;
        } else if (type === "IDAT") {
            idat.push(data);
        } else if (type === "IEND") {
            break;
        }
        offset += 12 + length;
    }

    const channels = CHANNELS[colorType];
    if (!channels || (colorType !== 3 && bitDepth !== 8)) throw new Error("Format PNG non pris en charge.");

    const raw = inflateSync(Buffer.concat(idat.map((part) => Buffer.from(part))));
    const bitsPerPixel = channels * bitDepth;
    const stride = Math.ceil((width * bitsPerPixel) / 8);
    const bpp = Math.max(1, bitsPerPixel >> 3);
    const rows = new Uint8Array(stride * height);
    let previous = new Uint8Array(stride);

    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)];
        const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
        const out = rows.subarray(y * stride, (y + 1) * stride);
        for (let x = 0; x < stride; x++) {
            const a = x >= bpp ? out[x - bpp] : 0;
            const b = previous[x];
            const c = x >= bpp ? previous[x - bpp] : 0;
            let value = line[x];
            if (filter === 1) value += a;
            else if (filter === 2) value += b;
            else if (filter === 3) value += (a + b) >> 1;
            else if (filter === 4) {
                const p = a + b - c;
                const pa = Math.abs(p - a);
                const pb = Math.abs(p - b);
                const pc = Math.abs(p - c);
                value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            }
            out[x] = value & 0xff;
        }
        previous = out;
    }

    if (colorType !== 3) return { width, height, channels, data: rows };

    // Palette : on déplie en RGB.
    const data = new Uint8Array(width * height * 3);
    const perByte = 8 / bitDepth;
    const mask = (1 << bitDepth) - 1;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const byte = rows[y * stride + Math.floor(x / perByte)];
            const shift = 8 - bitDepth * ((x % perByte) + 1);
            const index = bitDepth === 8 ? byte : (byte >> shift) & mask;
            data.set(palette.subarray(index * 3, index * 3 + 3), (y * width + x) * 3);
        }
    }
    return { width, height, channels: 3, data };
}

// Même conversion que `sharp().greyscale()` (luminance Rec. 709 calculée en
// lumière linéaire), pour que les dHash restent comparables à ceux déjà
// enregistrés en base.
const toLinear = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const toGamma = (v) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

/** Niveau de gris de chaque pixel. */
export function toGrey({ width, height, channels, data }) {
    const grey = new Uint8Array(width * height);
    for (let i = 0; i < grey.length; i++) {
        const p = i * channels;
        grey[i] = channels >= 3
            ? Math.round(toGamma(0.2126 * toLinear(data[p]) + 0.7152 * toLinear(data[p + 1]) + 0.0722 * toLinear(data[p + 2])))
            : data[p];
    }
    return grey;
}

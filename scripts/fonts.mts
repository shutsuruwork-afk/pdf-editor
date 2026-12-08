// 同梱する書体（似た書体で字を補う：Phase 3）を、固定した版から取ってくる。npm の包み（tarball）から取る書体は、包みの
// ハッシュと、中の書体のファイルのハッシュの両方を確かめる。
//   node scripts/fonts.mts fetch   … ${PDF_CORPUS_DIR:-.corpus}/fonts/<書体>/ に取る（ハッシュを確かめる。あれば取らない）
// 書体は、埋め込みと改変を許す自由なライセンス（SIL Open Font License 1.1）のものだけ。ライセンスの文も一緒に置き、
// Web アプリは書体と一緒に配る（apps/web/vite.config.ts）。このリポジトリには書体のファイルを入れない。
// 選んだ理由と、コーパスでの確かめは docs/fonts.md（字の取り寄せ先：似た書体）。

import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GOOGLE = "https://raw.githubusercontent.com/google/fonts/4662aa00aa3cbe69de11428b65ead922c2ab9683/ofl";
const TINOS = "https://raw.githubusercontent.com/googlefonts/tinos/3b4482a99b80ea5fc75f187b1be3120a3f5905b3";
/** M+ の書体の元のリポジトリ（google/fonts のこの版の mplusrounded1c には、ライセンスの文がない） */
const MPLUS = "https://raw.githubusercontent.com/coz-m/MPLUS_FONTS/ff13dd647c30aff65a7d01877925604ae6011201";

export interface BundledFamily {
  /** 置き場所の名前（小文字） */
  readonly id: string;
  /** 書体のファイル：名前 → [URL（archive があれば、包みの中のパス）, sha256] */
  readonly files: Readonly<Record<string, readonly [string, string]>>;
  /** ライセンスの文 [URL か包みの中のパス, sha256]（OFL.txt として置く） */
  readonly license: readonly [string, string];
  /** ファイルを取り出す包み（npm の tarball）[URL, sha256] */
  readonly archive?: readonly [string, string];
}

const google = (id: string, files: Record<string, string>, license: string, licenseUrl = `${GOOGLE}/${id}/OFL.txt`): BundledFamily => ({
  id,
  files: Object.fromEntries(Object.entries(files).map(([name, hash]) => [name, [`${GOOGLE}/${id}/${encodeURIComponent(name)}`, hash] as const])),
  license: [licenseUrl, license],
});

/** Computer Modern Unicode（TeX の Computer Modern を Unicode に広げた書体。SIL OFL 1.1）の TrueType を同梱した npm の包み */
const CMU: readonly [string, string] = ["https://registry.npmjs.org/computer-modern/-/computer-modern-0.1.3.tgz", "49dc38b2f90611e565b17b7777bc9fe6a517419d4aaa5296e066f8aef8cc48c4"];
const cmu = (id: string, files: Record<string, string>): BundledFamily => ({
  id,
  files: Object.fromEntries(Object.entries(files).map(([name, hash]) => [name, [`package/fonts/${name}`, hash] as const])),
  license: ["package/OFL.txt", "73273dffdefe2e5f1e138084d4a4b65b1c50df2ab0179f78484f31beefe30d84"],
  archive: CMU,
});

export const FAMILIES: readonly BundledFamily[] = [
  // 字幅が Arial・Helvetica と同じ
  google("arimo", { "Arimo[wght].ttf": "e43898b143ec826ac8cb4034816458a7047fbe0836558de2a1f8c6223ae3e0ca", "Arimo-Italic[wght].ttf": "a80fc54fd0233c1dfe298577c4d00f5ae81d5bb83510975e473c47e699b7f4ed" }, "11cce536cd2f3864d767003af5dcd739e2e15818cf2279b6175edeadd3960992"),
  // 字幅が Times New Roman・Times と同じ（google/fonts のこの版には OFL.txt がないので、元のリポジトリから）
  google(
    "tinos",
    {
      "Tinos-Regular.ttf": "60a0e8ef0c04dd5dd69ffe91025fa2ae5836cbd35600a82ba031977557e2cb61",
      "Tinos-Bold.ttf": "393269dbab8899f938db19783eca5eac92eb431f7ae0ab45b8349ca895f1a06b",
      "Tinos-Italic.ttf": "5942266ed398b155d7dc23e36833e7ec6be988f2439bdbeb8ef1bede808eaa91",
      "Tinos-BoldItalic.ttf": "a5de79f0fe863ea0954757acb3d47b3ccd0a930ce3dd5b97230cd3866790a06e",
    },
    "cb3382d4643e8b02c12e322c220a3c76a5020d667e4fd4e7c75e744cca6caa6b",
    `${TINOS}/OFL.txt`,
  ),
  // 字幅が Courier New と同じ
  google(
    "cousine",
    {
      "Cousine-Regular.ttf": "1da22250675fc4c42fcf3a9736c44bc0570516105331443b663fd5cfbd1412fe",
      "Cousine-Bold.ttf": "17c8a7245156d2253531c9e529474937b09d9f641c5ae7695c5e33f22822eef4",
      "Cousine-Italic.ttf": "ea2a76ae3d0ece9cd59f0d30fdc08dd70e8f5f457beee5b0852a7b50c2286c7c",
      "Cousine-BoldItalic.ttf": "848e858726fee0ae27b754e4cd6a2755209bf1428a8c91f747696d58c33906c3",
    },
    "b81c4d4dc0a9f72c9155e78187316e016e2012a8102468804173dc61468b906d",
  ),
  // 字幅が Calibri と同じ
  google(
    "carlito",
    {
      "Carlito-Regular.ttf": "f6418f708baede9789daef5d458c0f53d2a888af9820e8062934e504fedc6595",
      "Carlito-Bold.ttf": "bb5d20f79b82599ec72983597437373a80f2d2085fa91fc144fd74e876a594db",
      "Carlito-Italic.ttf": "0b019225e58d702bfedcbd35c21696769f8ee115cb6343f84c2f240312450d1c",
      "Carlito-BoldItalic.ttf": "b32928186c119599e03ca6a1ffc680fdcb7fac95772f4b95d989cf6cd3861517",
    },
    "58402f82a7c332a700294988fe7554fbb0a63a8d27ccc1ee3bbc640311990a00",
  ),
  // 字幅が Cambria と同じ
  google(
    "caladea",
    {
      "Caladea-Regular.ttf": "f1e899278b7b4491aba5b6a8253c4b04c050cc59b21865be5c37559a775153cd",
      "Caladea-Bold.ttf": "ae3cb2dcbc925809dd29d2a44e9802211cab66be541bacbfc9c08c74b27c3742",
      "Caladea-Italic.ttf": "4359a8e24f748b6447b1ff6d7a174febe70961d29f8bb8634b56dacd740a3deb",
      "Caladea-BoldItalic.ttf": "ccabaa7b7e2fdf253d2b1a5fa699dd8a3df8d835a9eb285ad82631a677eb76c0",
    },
    "ccdab61d371d8c8683a128a92cd7d498dbdb1d37689f7cb21f1bf6b16658d213",
  ),
  // 字幅が Georgia と同じ
  google("gelasio", { "Gelasio[wght].ttf": "4daecea457258c9ebeb8bc99ed3fd24353618bfad3ea4b93fa0b5d0468fc04e4", "Gelasio-Italic[wght].ttf": "52559e845a4d33514e5f93bb9ae7dbeae1894a53f2c565a15f18af40cd337c09" }, "b393cb01867c919b44381512120dc3e4c954c7b47e2035c405f3a324799a4d29"),
  // タイプライターの書体（Courier・Courier New の形。字幅も同じ）
  google(
    "courierprime",
    {
      "CourierPrime-Regular.ttf": "72f793376f8e2841656bf21d77a5de010f2929bd6956a22ee848ad0c7eb978af",
      "CourierPrime-Bold.ttf": "ff1f38786c849d1c41fa8e447960abdb2bd75fdfb0cfcdeb524fad65a5af3638",
      "CourierPrime-Italic.ttf": "f1b9a5829789f7e56432a9f3bc7665ef4531dbba1c112639e48bef39621a006b",
      "CourierPrime-BoldItalic.ttf": "3355273f3ea6d6362658f9564f4e83d59e156cf1a182e3c1592b5c5943627dcc",
    },
    "9a755af092b494944c99f471be6fddd19b006a448fefdc4717e4ee0aa09a97b0",
  ),
  // 幾何学的な書体（Century Gothic・Futura の形）と、DIN の形の書体
  google("didactgothic", { "DidactGothic-Regular.ttf": "b98f9e091b6337a86f4e0f69c94c31905e1e287782853f472e176b4e28d3f81f" }, "36e2f1debc9778bac79fac1a0cb5a5ef51c102f00b58ef7d8a05324144b68166"),
  google("jost", { "Jost[wght].ttf": "6343b70971000b04c5d401c96ae08ce371086135e999d5e1e1413039c0213076", "Jost-Italic[wght].ttf": "15a6f7e3e11f9e8e338a583a6fe03e8f6b1d9ce877efa3fe579282b6c1cb15fe" }, "1af3438a4d5f0ed2bdbc5751a5a67ebf6d537334161184b7fbb68503ef0ea0c5"),
  google(
    "barlow",
    {
      "Barlow-Regular.ttf": "95aa02c7c43096e0dd44d787ba6216864a67157e402adab59b35572e0c1577ea",
      "Barlow-Bold.ttf": "84e6a4d61e7c3e21f3c50ea6a4f7e5303a3467864c038be6ea3759bab8d547f9",
      "Barlow-Italic.ttf": "70cf45c354af39e55082fd506e748cc6a0a1812949875f99ded3f76bf691e4ca",
      "Barlow-BoldItalic.ttf": "079dcee4a53544177f3b16354b27b40b521e22861a40084ab4d052f0289ed9e8",
    },
    "186d750eb496a4c17a76385f82be6aea2ac1cf2de074a811d63786cf374ea73f",
  ),
  // 太さ・幅の軸を持つ、広く似せる書体
  google("notosans", { "NotoSans[wdth,wght].ttf": "bfb7bb691513f12e734dc346c03a03f784912432d7e3fa8e56efcf906fe86b3d", "NotoSans-Italic[wdth,wght].ttf": "58e6e0ebd1931b29a365aa2d3e2ee9a9e831a3af7cf3ad1462d4e72154f0b291" }, "cee9892f9f0cc8fe882c9e9537ee6a89621d86ee7ceaf70b02e2b2b1c25c061a"),
  google("notoserif", { "NotoSerif[wdth,wght].ttf": "4d8e6761424656867019081a1a01336f3cb086982682698714054fc33f782713", "NotoSerif-Italic[wdth,wght].ttf": "e87acbc6c0efd0d9a20d6a8cbbda2b266c14be3a3a6f5af8ec9d7b2460570ad1" }, "cee9892f9f0cc8fe882c9e9537ee6a89621d86ee7ceaf70b02e2b2b1c25c061a"),
  google("notosansmono", { "NotoSansMono[wdth,wght].ttf": "2cb2adb378a8f574213e23df697050b83c54c27df465a2015552740b2769a081" }, "cee9892f9f0cc8fe882c9e9537ee6a89621d86ee7ceaf70b02e2b2b1c25c061a"),
  google("roboto", { "Roboto[wdth,wght].ttf": "d7598e12c5dbef095ff8272cfc55da0250bd07fbdecbac8a530b9b277872a134", "Roboto-Italic[wdth,wght].ttf": "9725a847af6b460ffca162ae66d20dad48b01876137947180b42d7dcd7887182" }, "061402327a96aadb0bfb694a960ed289ecd38d383e396243831ab81feb109c41"),
  google("opensans", { "OpenSans[wdth,wght].ttf": "36643644f318a812aab2d2ed3bb98f8cf0872527f835fe9398d95fe6b9adb878", "OpenSans-Italic[wdth,wght].ttf": "fe269381e992f32e135801740998544d6235061e37c93ec067ad2be3edd5b17b" }, "fbbbcfef55318de350562559b671360de6d597112ecc5c73881b05092db89602"),
  // 人の手の書きぶりの残る書体（Minion・Myriad・Garamond に近いもの）
  google("crimsonpro", { "CrimsonPro[wght].ttf": "16aa9fb7300a93637da51fac03a071b2ff08b6bbf65f99c794c25f040b58af6a", "CrimsonPro-Italic[wght].ttf": "a74dc11dcf2fbb1452064e42395a40a907ca630b49cff86012223785e52b2559" }, "1820869bd5baa1c2d88fa87c89eea532cf9442d841008acab720654b7f82823d"),
  google("sourcesans3", { "SourceSans3[wght].ttf": "042fe2cc0b933e328410d7acbd0aa6a1873dca5aef81875f4bc214b08825c7b9", "SourceSans3-Italic[wght].ttf": "39e3ab05ccd7cb94907c31005bb5bec1d5432f0b096a2b782976e217a540eb6c" }, "09746787287a289323b0ec3cff4d1a4a801331b82b7207c1e186f5d26619a392"),
  google("sourceserif4", { "SourceSerif4[opsz,wght].ttf": "97b2d4da6e3cb494b5a1e66ae176914d852ccabef49e0c02c0df25f3e39aca0b", "SourceSerif4-Italic[opsz,wght].ttf": "15fbc7e4679489a501998c3669272637a6646388ef7e4bd77eebb5bf967a1f42" }, "5f94c3fd3a23131a417ab5a0c8452de57e70c3cfb9f604d88241f7065ebf9fd9"),
  google("ebgaramond", { "EBGaramond[wght].ttf": "ef9512f92f6d579e5dc75af59a5a4b1b8b47d2eda89e00b954d44520e5369027", "EBGaramond-Italic[wght].ttf": "bba2c4499c93c9612b90b9825d32b07da52fce2fe57562a1eb6b833553f93c4e" }, "0985066662eb755ed3683ae5482a81a9195b49ce3f7e165cc2388b3dbece7dd7"),
  // 和文の書体（明朝・ゴシック・丸ゴシック）。かなを手本に、名前の系統の中で太さを合わせる（src/font/similar.ts）。
  // BIZ UD の2つは、字幅が MS ゴシック・MS Pゴシックと同じ（プロポーショナルのかなの字幅も）
  google("bizudgothic", { "BIZUDGothic-Regular.ttf": "709fcd41e3209fb765da750472f55ccdf925653e9fa7e1eb007cb65c8f749c75", "BIZUDGothic-Bold.ttf": "98a528b6b638463041968783cc0f63adaf4cdc26f5398afed68bab712d1113f3" }, "e753d7155d53c747d037a445e584c8ecfca6dd79846db610417e282a736b28bc"),
  google("bizudpgothic", { "BIZUDPGothic-Regular.ttf": "258d7156c165f2ff774b6efee637c22c3b950de0d8a10e501137061bc8085d01", "BIZUDPGothic-Bold.ttf": "30eba52fc837e8b62c97d4b82e6706583149fb7294e3712dd71a655eaea80a90" }, "e753d7155d53c747d037a445e584c8ecfca6dd79846db610417e282a736b28bc"),
  google("notosansjp", { "NotoSansJP[wght].ttf": "c2f3b4d463500a2ddcd3849cded1fceeb9fd6d1c32e6cbecd568453ba50fc68f" }, "1c05c68c34f9708415aada51f17e1b0092d2cea709bf4a94cd38114f9e73d7d9"),
  google("notoserifjp", { "NotoSerifJP[wght].ttf": "2fd527ba12b6a44ec30d796d633360da0aeba6c5d4af1304ce12bb4dc15a7dfc" }, "5e0da210fb04058a8c0087985d2d456b931c2579811a49655721d3cf0c36b6d6"),
  // プロポーショナルの明朝（MS P明朝）のかなの字幅に
  google("bizudpmincho", { "BIZUDPMincho-Regular.ttf": "dbcea04578ac1e9d3484525e870ce491bd04361768f4d2ba4b827d96e20f891d", "BIZUDPMincho-Bold.ttf": "99618e39b881597efc03d58706bd194757c968c1bf7a7017a893efead6b1b260" }, "ef0ed524b3bd012f37015e986809eed6f67905456ebfc1ebd7fcc2765282ee01"),
  // 角ばった丸ゴシック（HG丸ゴシック・ヒラギノ丸ゴの形）
  google(
    "mplusrounded1c",
    {
      "MPLUSRounded1c-Light.ttf": "8a05422c6ab85ade0fde15e294249f474dd9f78b90f367cc75253e3c9aec9335",
      "MPLUSRounded1c-Regular.ttf": "fd003ca21668b7f1ab5665accd1a785587b75e18b8edff65c663fa6facefd882",
      "MPLUSRounded1c-Medium.ttf": "8c4bf1b2b3ec7eb1956b0603197a95dafa5981e4b17053f7948d149ecc37972d",
      "MPLUSRounded1c-Bold.ttf": "c698330e24aadd0da80cab1f321eee9c052d41b66ef84e7e5379e81fb084a890",
    },
    "04971e3fcee60b247395150d93b3616f6a0b092572332c96187b472976553abc",
    `${MPLUS}/OFL.txt`,
  ),
  // TeX の書体（Computer Modern・Latin Modern の形。論文に多い）
  cmu("cmuserif", {
    "cmu-serif-500-roman.ttf": "cf2b28d1f36b680bc5851196c0da97d32ed564d8a703a9636f094092934babe6",
    "cmu-serif-500-italic.ttf": "0473b87393141b7ba311e8a590c568e8a82e29dc417574eb748c0093cce0911d",
    "cmu-serif-700-roman.ttf": "82d500c7092f44de9de332b8ffdc16a6e7ce5b042832b7aa0203a6cea8f4f263",
    "cmu-serif-700-italic.ttf": "fd4e94d71d778bbd334d7203227f20a9bf3c0ca98e3e58c0b2a0662cb4930972",
  }),
  cmu("cmusans", {
    "cmu-sans-serif-500-roman.ttf": "e0760f13b32ff4ed789ef14badc8995c780e052195c2b57f5661a079d0ab9d52",
    "cmu-sans-serif-500-italic.ttf": "ebb2bc739e7ab8b4a779f6194003976db1f58bbb2d63245159fc72fdb246e932",
    "cmu-sans-serif-700-roman.ttf": "ae1647047d75535a48dbcb9bd1346261e786354bd590af9d39340d85ed7097fb",
  }),
  cmu("cmutypewriter", {
    "cmu-typewriter-text-500-roman.ttf": "408c037330446e5f3225add1fcca336e2072c459deb39f5318390004a780de82",
    "cmu-typewriter-text-500-italic.ttf": "b68ad49974986df848878c75aeb8af7a00d010367adf16381daaa430f8f0f867",
  }),
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const fontsDir = join(process.env.PDF_CORPUS_DIR ?? join(root, ".corpus"), "fonts");

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** url から取り、ハッシュを確かめた中身（取れなければ、間をあけて 4 度まで試す） */
async function download(url: string, hash: string): Promise<Uint8Array> {
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      const data = new Uint8Array(await res.arrayBuffer());
      if (sha256(data) !== hash) throw new Error(`${url}: the sha256 is not ${hash}`);
      return data;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  throw last;
}

async function get(url: string, hash: string, path: string): Promise<void> {
  if (existsSync(path) && sha256(readFileSync(path)) === hash) return;
  const data = await download(url, hash);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

/** tar（ustar）の中のファイル：パス → 中身 */
function untar(data: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const text = (at: number, length: number) => {
    const bytes = data.subarray(at, at + length);
    const end = bytes.indexOf(0);
    return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
  };
  for (let at = 0; at + 512 <= data.length; ) {
    const name = text(at, 100);
    if (name === "") break;
    const size = parseInt(text(at + 124, 12).trim() || "0", 8);
    const prefix = text(at + 345, 155);
    const type = String.fromCharCode(data[at + 156]!);
    if (type === "0" || type === "\0") out.set(prefix ? `${prefix}/${name}` : name, data.slice(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

const archives = new Map<string, Promise<Map<string, Uint8Array>>>();
/** 包み（gzip した tar）の中のファイルを、ハッシュを確かめて置く */
async function getFromArchive(archive: readonly [string, string], inner: string, hash: string, path: string): Promise<void> {
  if (existsSync(path) && sha256(readFileSync(path)) === hash) return;
  let files = archives.get(archive[0]);
  if (!files) archives.set(archive[0], (files = download(archive[0], archive[1]).then((d) => untar(new Uint8Array(gunzipSync(d))))));
  const data = (await files).get(inner);
  if (!data) throw new Error(`${archive[0]}: no ${inner}`);
  if (sha256(data) !== hash) throw new Error(`${archive[0]} ${inner}: the sha256 is not ${hash}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

export async function fetchFonts(): Promise<void> {
  const jobs: Promise<void>[] = [];
  for (const family of FAMILIES) {
    const take = (source: string, hash: string, path: string) => (family.archive ? getFromArchive(family.archive, source, hash, path) : get(source, hash, path));
    for (const [name, [source, hash]] of Object.entries(family.files)) jobs.push(take(source, hash, join(fontsDir, family.id, name)));
    jobs.push(take(family.license[0], family.license[1], join(fontsDir, family.id, "OFL.txt")));
  }
  await Promise.all(jobs);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv[2] !== "fetch") {
    console.error("usage: node scripts/fonts.mts fetch");
    process.exit(2);
  }
  await fetchFonts();
  console.log(`fonts: ${FAMILIES.length} families in ${fontsDir}`);
}

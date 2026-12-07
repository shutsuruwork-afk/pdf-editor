// Quartz（Apple の PDF の描画。プレビュー・Safari・PDFKit が使う CoreGraphics）でページを描き、PPM（P6）に書く。macOS だけ。
// 標準入力の1行ごとに：PDF のパス・ページの番号（0 から）・倍率（1 は 72 dpi）・書く先のパス（タブ区切り）。
// 描いたページごとに、標準出力に書く先のパスを1行。描けなかったページは書かない（呼ぶ側が、書かれていないことで分かる）。
import CoreGraphics
import Foundation

func fail(_ message: String) {
  FileHandle.standardError.write(Data((message + "\n").utf8))
}

while let line = readLine() {
  let parts = line.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
  guard parts.count == 4, let index = Int(parts[1]), let scale = Double(parts[2]) else { continue }
  let (path, out) = (parts[0], parts[3])
  guard let doc = CGPDFDocument(URL(fileURLWithPath: path) as CFURL), let page = doc.page(at: index + 1) else {
    fail("\(path): cannot open page \(index)")
    continue
  }
  let box = page.getBoxRect(.cropBox)
  let width = Int((box.width * scale).rounded())
  let height = Int((box.height * scale).rounded())
  guard width > 0, height > 0,
    let space = CGColorSpace(name: CGColorSpace.sRGB),
    let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space,
                        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
  else {
    fail("\(path): cannot make a \(width)x\(height) bitmap")
    continue
  }
  ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
  ctx.scaleBy(x: scale, y: scale)
  ctx.translateBy(x: -box.minX, y: -box.minY)
  ctx.drawPDFPage(page)
  guard let data = ctx.data else { continue }
  // ビットマップの最初の行が、画の上の端
  let bytes = data.bindMemory(to: UInt8.self, capacity: width * height * 4)
  var ppm = Data("P6 \(width) \(height) 255\n".utf8)
  var rgb = [UInt8](repeating: 0, count: width * height * 3)
  for i in 0..<(width * height) {
    rgb[i * 3] = bytes[i * 4]
    rgb[i * 3 + 1] = bytes[i * 4 + 1]
    rgb[i * 3 + 2] = bytes[i * 4 + 2]
  }
  ppm.append(contentsOf: rgb)
  do {
    try ppm.write(to: URL(fileURLWithPath: out))
    print(out)
  } catch {
    fail("\(out): \(error)")
  }
}

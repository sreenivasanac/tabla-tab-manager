import Foundation
import TablaCore

/// One browser profile's search index: BM25 over words, and (when on-device embeddings are there)
/// cosine similarity over meaning, fused by reciprocal rank. A value type the engine holds per profile.
public struct HybridIndex: Sendable {
    public private(set) var docs: [SearchDoc] = []
    private var termFrequency: [[String: Int]] = []
    private var lengths: [Int] = []
    private var documentFrequency: [String: Int] = [:]
    private var averageLength: Double = 0
    /// One unit vector per doc, or empty when meaning search is unavailable.
    public private(set) var vectors: [[Float]] = []

    public init() {}

    public static func text(_ doc: SearchDoc) -> String { "\(doc.title) \(doc.spaceTitle) \(doc.url)" }

    public init(docs: [SearchDoc], vectors: [[Float]]? = nil) {
        self.docs = docs
        for doc in docs {
            // The title counts double: a word in a title says more than the same word in an address.
            let words = Tokens.words(doc.title) + Tokens.words(Self.text(doc))
            var tf: [String: Int] = [:]
            for w in words { tf[w, default: 0] += 1 }
            termFrequency.append(tf)
            lengths.append(words.count)
            for w in tf.keys { documentFrequency[w, default: 0] += 1 }
        }
        averageLength = docs.isEmpty ? 0 : Double(lengths.reduce(0, +)) / Double(docs.count)
        if let vectors, vectors.count == docs.count { self.vectors = vectors.map(Vector.normalized) }
    }

    public var hasVectors: Bool { !vectors.isEmpty }

    /// BM25 (k1 1.2, b 0.75). Returns doc indices with a positive score, best first.
    public func keywordRanking(_ query: String, limit: Int = Tabla.rrfCandidateLimit) -> [(index: Int, score: Double)] {
        let terms = Tokens.words(query)
        guard !terms.isEmpty, !docs.isEmpty else { return [] }
        let n = Double(docs.count)
        var scored: [(Int, Double)] = []
        for i in docs.indices {
            var score = 0.0
            for term in terms {
                // A query word also matches a longer word it begins ("clock" finds "clocks").
                var count = termFrequency[i][term] ?? 0
                if term.count >= 3 { for (word, n) in termFrequency[i] where word.count > term.count && word.hasPrefix(term) { count += n } }
                guard count > 0 else { continue }
                let tf = Double(count)
                let df = Double(documentFrequency[term] ?? 1)
                let idf: Double = log(1 + (n - df + 0.5) / (df + 0.5))
                let lengthNorm: Double = 1 - 0.75 + 0.75 * Double(lengths[i]) / max(averageLength, 1)
                score += idf * (tf * 2.2) / (tf + 1.2 * lengthNorm)
            }
            if score > 0 { scored.append((i, score)) }
        }
        scored.sort { a, b in a.1 != b.1 ? a.1 > b.1 : a.0 < b.0 }
        return scored.prefix(limit).map { (index: $0.0, score: $0.1) }
    }

    /// Cosine similarity to a query vector, best first. Only docs at least a little alike are returned.
    public func semanticRanking(_ queryVector: [Float], limit: Int = Tabla.rrfCandidateLimit, floor: Float = 0.2) -> [(index: Int, score: Double)] {
        guard hasVectors else { return [] }
        let q = Vector.normalized(queryVector)
        var scored: [(index: Int, score: Double)] = []
        for i in vectors.indices {
            let similarity = Vector.dot(q, vectors[i])
            if similarity >= floor { scored.append((index: i, score: Double(similarity))) }
        }
        scored.sort { a, b in a.score != b.score ? a.score > b.score : a.index < b.index }
        return Array(scored.prefix(limit))
    }

    /// Reciprocal rank fusion: each list gives a doc 1 / (k + rank). A doc high in either list does
    /// well; one high in both does best. Scores from different rankers never need to be comparable.
    public static func fuse(_ rankings: [[Int]], k: Int = Tabla.rrfK) -> [(index: Int, score: Double)] {
        var scores: [Int: Double] = [:]
        for ranking in rankings {
            for (rank, index) in ranking.enumerated() { scores[index, default: 0] += 1 / Double(k + rank + 1) }
        }
        return scores.map { (index: $0.key, score: $0.value) }.sorted { $0.score != $1.score ? $0.score > $1.score : $0.index < $1.index }
    }

    /// Keyword and meaning results fused; keyword only when there is no query vector.
    public func search(_ query: String, queryVector: [Float]?, limit: Int) -> SearchOutcome {
        let keyword = keywordRanking(query).map(\.index)
        guard let queryVector, hasVectors else {
            return SearchOutcome(hits: keywordRanking(query, limit: limit).map { SearchHit(id: docs[$0.index].id, spaceId: docs[$0.index].spaceId, score: $0.score) }, mode: "keyword")
        }
        let fused = Self.fuse([keyword, semanticRanking(queryVector).map(\.index)])
        return SearchOutcome(hits: fused.prefix(limit).map { SearchHit(id: docs[$0.index].id, spaceId: docs[$0.index].spaceId, score: $0.score) }, mode: "hybrid")
    }
}

/// Embeddings kept on disk per browser profile (`embeddings/<deviceId>.bin`), keyed by the SHA-256
/// of the text they were made from, so a restart re-embeds only what changed.
public struct EmbeddingCache: Sendable {
    public private(set) var entries: [String: [Float]] = [:]
    public init() {}

    public static func key(_ text: String) -> String { JSON.sha256Hex(Data(text.utf8)) }

    /// File layout: "TBLE", UInt32 count, UInt32 dimension, then per entry 32 key bytes and `dimension` Float32.
    public init(contentsOf url: URL) {
        guard let data = try? Data(contentsOf: url), data.count >= 12, data.prefix(4) == Data("TBLE".utf8) else { return }
        let count = Int(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 4, as: UInt32.self).littleEndian })
        let dimension = Int(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 8, as: UInt32.self).littleEndian })
        let stride = 32 + dimension * 4
        guard dimension > 0, dimension <= 8192, data.count == 12 + count * stride else { return }
        data.withUnsafeBytes { raw in
            for i in 0..<count {
                let base = 12 + i * stride
                let key = (0..<32).map { String(format: "%02x", raw[base + $0]) }.joined()
                entries[key] = (0..<dimension).map { Float(bitPattern: raw.loadUnaligned(fromByteOffset: base + 32 + $0 * 4, as: UInt32.self).littleEndian) }
            }
        }
    }

    public mutating func set(_ key: String, _ vector: [Float]) { entries[key] = vector }

    /// Writes only the entries in `keep` (what the library still holds), atomically.
    public func write(to url: URL, keeping keep: Set<String>) throws {
        let kept = entries.filter { keep.contains($0.key) && $0.key.count == 64 }.sorted { $0.key < $1.key }
        guard let dimension = kept.first?.value.count, kept.allSatisfy({ $0.value.count == dimension }) else { try? FileManager.default.removeItem(at: url); return }
        var data = Data("TBLE".utf8)
        var count = UInt32(kept.count).littleEndian, dim = UInt32(dimension).littleEndian
        data.append(Data(bytes: &count, count: 4))
        data.append(Data(bytes: &dim, count: 4))
        for (key, vector) in kept {
            var index = key.startIndex
            for _ in 0..<32 {
                let next = key.index(index, offsetBy: 2)
                data.append(UInt8(key[index..<next], radix: 16) ?? 0)
                index = next
            }
            for value in vector { var bits = value.bitPattern.littleEndian; data.append(Data(bytes: &bits, count: 4)) }
        }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: url, options: .atomic)
    }
}

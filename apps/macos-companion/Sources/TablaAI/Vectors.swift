import Foundation
import TablaCore

/// Turns text into vectors. The Mac app's search by meaning needs a real one (`NLContextualEmbedder`);
/// clustering and shortlisting fall back to `HashedEmbedder` when none is available.
public protocol TextEmbedder: Sendable {
    /// False when the vectors only reflect shared words, not meaning.
    var isSemantic: Bool { get }
    /// True when `embed` can run now. Cheap: asked whenever the app reports what it can do.
    var isAvailable: Bool { get }
    /// One vector per text, or nil when the embedder cannot run right now (its assets are not on this Mac yet).
    func embed(_ texts: [String]) async -> [[Float]]?
}

public enum Vector {
    public static func dot(_ a: [Float], _ b: [Float]) -> Float {
        var total: Float = 0
        for i in 0..<min(a.count, b.count) { total += a[i] * b[i] }
        return total
    }

    public static func normalized(_ v: [Float]) -> [Float] {
        let length = dot(v, v).squareRoot()
        return length > 0 ? v.map { $0 / length } : v
    }

    /// Cosine similarity, -1 to 1. Zero for an empty or all-zero vector.
    public static func cosine(_ a: [Float], _ b: [Float]) -> Float {
        let (la, lb) = (dot(a, a).squareRoot(), dot(b, b).squareRoot())
        return la > 0 && lb > 0 ? dot(a, b) / (la * lb) : 0
    }

    public static func mean(_ vectors: [[Float]]) -> [Float] {
        guard let first = vectors.first else { return [] }
        var out = [Float](repeating: 0, count: first.count)
        for v in vectors { for i in 0..<min(out.count, v.count) { out[i] += v[i] } }
        return out.map { $0 / Float(vectors.count) }
    }
}

public enum Tokens {
    /// Lowercased words and numbers of at least two characters, in any script.
    public static func words(_ text: String) -> [String] {
        text.lowercased().split(whereSeparator: { !($0.isLetter || $0.isNumber) }).map(String.init).filter { $0.count >= 2 }
    }
}

/// Word-overlap vectors by feature hashing: no model, always available, the same on every run.
public struct HashedEmbedder: TextEmbedder {
    public let dimension: Int
    public init(dimension: Int = 256) { self.dimension = dimension }
    public var isSemantic: Bool { false }
    public var isAvailable: Bool { true }

    /// FNV-1a, so a word lands in the same slot in every process (Swift's own hashing is seeded per run).
    static func slot(_ word: String, _ dimension: Int) -> Int {
        var hash: UInt64 = 0xcbf29ce484222325
        for byte in word.utf8 { hash = (hash ^ UInt64(byte)) &* 0x100000001b3 }
        return Int(hash % UInt64(dimension))
    }

    public func vector(_ text: String) -> [Float] {
        var v = [Float](repeating: 0, count: dimension)
        for word in Tokens.words(text) { v[Self.slot(word, dimension)] += 1 }
        return Vector.normalized(v)
    }

    public func embed(_ texts: [String]) async -> [[Float]]? { texts.map(vector) }
}

/// A small, repeatable random source (SplitMix64) so clustering gives the same answer every run.
struct SeededGenerator: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state &+= 0x9e3779b97f4a7c15
        var z = state
        z = (z ^ (z >> 30)) &* 0xbf58476d1ce4e5b9
        z = (z ^ (z >> 27)) &* 0x94d049bb133111eb
        return z ^ (z >> 31)
    }
}

/// Token-saving helpers in the style of the owner's `constella`: cluster many items, show the model
/// one representative of each cluster, and shortlist candidate labels by similarity before asking.
public enum Clusterer {
    /// Similarity at or above which a nearest label is accepted without asking a model.
    public static let accept: Float = Float(Tabla.jevAcceptThreshold)

    /// Mini-batch k-means on unit vectors. Returns the cluster index of every vector.
    public static func kmeans(_ vectors: [[Float]], k: Int, iterations: Int = 20, batch: Int = 64, seed: UInt64 = 42) -> [Int] {
        guard !vectors.isEmpty, k > 0 else { return [] }
        let k = min(k, vectors.count)
        if k == vectors.count { return Array(vectors.indices) }
        var generator = SeededGenerator(state: seed)
        let unit = vectors.map(Vector.normalized)
        // k-means++ style start: each next centre is the point least like the centres so far.
        var centres: [[Float]] = [unit[Int.random(in: 0..<unit.count, using: &generator)]]
        // How like its closest centre each point is so far; the least alike becomes the next centre.
        var closeness: [Float] = unit.map { Vector.dot($0, centres[0]) }
        while centres.count < k {
            let far = closeness.indices.min { closeness[$0] < closeness[$1] }!
            centres.append(unit[far])
            for i in unit.indices { closeness[i] = max(closeness[i], Vector.dot(unit[i], unit[far])) }
        }
        var counts = [Float](repeating: 1, count: k)
        for _ in 0..<iterations {
            let sample = unit.count <= batch ? Array(unit.indices) : (0..<batch).map { _ in Int.random(in: 0..<unit.count, using: &generator) }
            for index in sample {
                let c = nearest(unit[index], centres)
                counts[c] += 1
                let rate = 1 / counts[c]
                for d in 0..<centres[c].count { centres[c][d] += rate * (unit[index][d] - centres[c][d]) }
            }
        }
        return unit.map { nearest($0, centres) }
    }

    static func nearest(_ v: [Float], _ centres: [[Float]]) -> Int {
        // `v` is a unit vector and the centres stay close to unit length, so the dot product ranks them.
        var best = 0
        var bestScore = -Float.infinity
        for (i, centre) in centres.enumerated() {
            let score = Vector.dot(v, centre)
            if score > bestScore { best = i; bestScore = score }
        }
        return best
    }

    /// At most `count` indices that stand for the whole set: the item closest to the middle of each cluster,
    /// in their original order. With `count` at or above the set's size, every index.
    public static func representatives(_ vectors: [[Float]], count: Int, seed: UInt64 = 42) -> [Int] {
        guard count < vectors.count else { return Array(vectors.indices) }
        guard count > 0 else { return [] }
        let labels = kmeans(vectors, k: count, seed: seed)
        var picks: [Int] = []
        for cluster in Set(labels).sorted() {
            let members = labels.indices.filter { labels[$0] == cluster }
            let centre = Vector.mean(members.map { Vector.normalized(vectors[$0]) })
            picks.append(members.max { Vector.cosine(vectors[$0], centre) < Vector.cosine(vectors[$1], centre) }!)
        }
        return picks.sorted()
    }

    /// The `limit` labels most similar to `vector`, best first. Ties keep the labels' given order.
    public static func shortlist<ID>(_ vector: [Float], labels: [(id: ID, vector: [Float])], limit: Int = Tabla.aiShortlist) -> [(id: ID, similarity: Float)] {
        var scored: [(offset: Int, id: ID, similarity: Float)] = []
        for (offset, label) in labels.enumerated() { scored.append((offset, label.id, Vector.cosine(vector, label.vector))) }
        scored.sort { a, b in a.similarity != b.similarity ? a.similarity > b.similarity : a.offset < b.offset }
        return scored.prefix(limit).map { (id: $0.id, similarity: $0.similarity) }
    }
}

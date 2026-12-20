import Foundation
import NaturalLanguage

/// On-device sentence vectors from `NLContextualEmbedding`. Its model files are downloaded by macOS
/// on request; until they are on this Mac, `embed` returns nil and search stays keyword-only.
public final class NLContextualEmbedder: TextEmbedder, @unchecked Sendable {
    private let lock = NSLock()
    private let model: NLContextualEmbedding?
    private var loaded = false
    private var requested = false

    public init(language: NLLanguage = .english) {
        model = NLContextualEmbedding(language: language)
    }

    public var isSemantic: Bool { true }
    public var isAvailable: Bool { isReady }

    /// True when the model's files are on this Mac. Asks macOS to fetch them, once, when they are not.
    public var isReady: Bool {
        guard let model else { return false }
        if model.hasAvailableAssets { return true }
        let ask = lock.withLock { () -> Bool in
            if requested { return false }
            requested = true
            return true
        }
        // Not awaited: search works by keyword meanwhile, and picks the model up once it has arrived.
        if ask { model.requestAssets { _, _ in } }
        return false
    }

    public func embed(_ texts: [String]) async -> [[Float]]? {
        guard let model, isReady else { return nil }
        return lock.withLock { () -> [[Float]]? in
            if !loaded {
                guard (try? model.load()) != nil else { return nil }
                loaded = true
            }
            var out: [[Float]] = []
            out.reserveCapacity(texts.count)
            for text in texts {
                // One vector per text: the mean of its token vectors.
                var sum = [Double](repeating: 0, count: model.dimension)
                var count = 0
                // Long titles are cut to what the model reads; the range walked is that same clipped string's.
                let clipped = String(text.prefix(512))
                if let result = try? model.embeddingResult(for: clipped, language: nil) {
                    result.enumerateTokenVectors(in: clipped.startIndex..<clipped.endIndex) { vector, _ in
                        for i in 0..<min(sum.count, vector.count) { sum[i] += vector[i] }
                        count += 1
                        return true
                    }
                }
                out.append(count == 0 ? [Float](repeating: 0, count: sum.count) : Vector.normalized(sum.map { Float($0 / Double(count)) }))
            }
            return out
        }
    }
}

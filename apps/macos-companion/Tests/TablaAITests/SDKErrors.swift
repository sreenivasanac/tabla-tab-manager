import FoundationModels

/// Real instances of the errors the on-device model throws on macOS 26, for the mapping test.
struct LanguageModelSessionContext {
    let exceeded: any Error
    let guardrail: any Error
    let language: any Error
    let rate: any Error

    static func make() -> LanguageModelSessionContext {
        let context = LanguageModelSession.GenerationError.Context(debugDescription: "test")
        return LanguageModelSessionContext(
            exceeded: LanguageModelSession.GenerationError.exceededContextWindowSize(context),
            guardrail: LanguageModelSession.GenerationError.guardrailViolation(context),
            language: LanguageModelSession.GenerationError.unsupportedLanguageOrLocale(context),
            rate: LanguageModelSession.GenerationError.rateLimited(context))
    }
}

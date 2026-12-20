import Foundation
import TablaCore

/// The words the models are given. One place, so they can be read and tuned.
enum Prompts {
    static let letters = Array("ABCDEFGH").map(String.init)

    static func clip(_ text: String, _ max: Int) -> String { text.count > max ? String(text.prefix(max - 1)) + "…" : text }

    /// Host and path only: a query string or fragment often carries a token or an id.
    static func bareUrl(_ raw: String) -> String {
        guard let parts = URLComponents(string: raw), let host = parts.host else { return clip(raw, 80) }
        return clip(host + (parts.path == "/" ? "" : parts.path), 80)
    }

    static func line(_ number: Int, _ tab: AITab) -> String { "\(number). \(clip(tab.title, 90)) — \(bareUrl(tab.url))" }
    static func lines(_ tabs: [AITab]) -> String { tabs.enumerated().map { line($0.offset + 1, $0.element) }.joined(separator: "\n") }

    static let nameInstructions = "You name browser workspaces. Give a name of 1 to 4 words, in the language of the tabs, with normal capitalisation."
    static func namePrompt(_ tabs: [AITab]) -> String { "Tabs in this workspace:\n\(lines(tabs))" }

    static let kindInstructions = "You sort browser workspaces into work (active tasks: tools, tickets, documents being edited, dashboards, communication) or knowledge (things kept to read or refer to: articles, papers, documentation, reference, bookmarks)."
    static func kindPrompt(title: String, _ tabs: [AITab]) -> String { "Workspace: \(clip(title, 80))\nTabs:\n\(lines(tabs))" }

    static func movesInstructions(_ mode: AIMoveMode) -> String {
        let rule = mode == .reorganize
            ? "For each tab that has a clearly better home among the listed workspaces, propose moving it."
            : "Propose a move only for a tab that clearly does not belong in its current workspace and clearly belongs in one of the listed workspaces."
        return "You tidy browser tabs across existing workspaces. \(rule) Most tabs should stay. Never invent a workspace: use only the letters given."
    }

    static func movesPrompt(space: AISpace, tabs: [AITab], shortlist: [AISpace]) -> String {
        let others = shortlist.enumerated().map { "\(letters[$0.offset]). \(clip($0.element.title, 60)) (e.g. \($0.element.tabs.prefix(3).map { clip($0.title, 40) }.joined(separator: "; ")))" }.joined(separator: "\n")
        return "Current workspace: \(clip(space.title, 80))\nIts tabs:\n\(lines(tabs))\n\nOther workspaces:\n\(others)"
    }
}

import SwiftUI
import TablaCore
import TablaIntake
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
  override func viewDidLoad() {
    super.viewDidLoad()
    let mode = UserDefaults(suiteName: TablaIntake.Group.id)?.string(forKey: "mode") ?? "Dark"
    overrideUserInterfaceStyle = mode == "System" ? .unspecified : mode == "Light" ? .light : .dark
    let host = UIHostingController(rootView: PickerView(context: extensionContext))
    addChild(host)
    host.view.frame = view.bounds
    host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(host.view)
    host.didMove(toParent: self)
  }
}
private struct PickerView: View {
  let context: NSExtensionContext?
  @State private var url = ""
  @State private var title = ""
  @State private var query = ""
  @State private var error = ""
  @State private var selection = ""
  @State private var destinations = [Destination]()
  @State private var busy = false
  @State private var handed = false
  @State private var ready = false
  @State private var id = TablaCore.ID.next()
  var body: some View {
    NavigationStack {
      Group {
        if ready && !handed {
          picker.searchable(text: $query, prompt: "Find a Space")
        } else {
          picker
        }
      }.textCase(nil).navigationTitle(
        handed ? "Shared Space" : "Save to Tabla"
      ).navigationBarTitleDisplayMode(.inline)
        .toolbar {
          if !handed {
            ToolbarItem(placement: .cancellationAction) {
              Button("Cancel") { context?.cancelRequest(withError: CocoaError(.userCancelled)) }
            }
          }
          ToolbarItem(placement: .confirmationAction) {
            Button(handed ? "Done" : "Save") { if handed { finish() } else { save() } }.disabled(
              !handed && (busy || selection.isEmpty))
          }
        }
    }.tint(accent).onAppear { load() }
  }
  @Environment(\.colorScheme) var scheme
  private var picker: some View {
    List {
      if !error.isEmpty {
        Section {
          Text(error).foregroundStyle(.red)
          Button("Retry") { if ready { save() } else { load() } }
        }
      }
      if handed {
        Text("Open Tabla to view this shared Space")
      } else if ready {
        Section {
          TextField("Page title", text: $title)
          Text(URL(string: url)?.host ?? "").foregroundStyle(.secondary)
        }
        if destinations.isEmpty {
          Text("Open Tabla and create a Space first.")
        } else {
          Section("Save to") {
            ForEach(
              destinations.filter {
                query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)
              }
            ) { s in
              Button {
                selection = s.id
              } label: {
                HStack {
                  Capsule().fill(Palette.space(s.color, dark: dark)).frame(width: 5, height: 24)
                  Text(s.title).lineLimit(1)
                  Spacer()
                  Text("\(s.tabCount)").foregroundStyle(.secondary)
                  if selection == s.id { Image(systemName: "checkmark") }
                }.frame(minHeight: 44)
              }.foregroundStyle(.primary)
            }
          }
        }
      } else if error.isEmpty {
        ProgressView()
      }
    }
  }
  var dark: Bool { scheme == .dark }
  var accent: Color {
    Palette.accent(
      UserDefaults(suiteName: TablaIntake.Group.id)?.integer(forKey: "theme") ?? 0, dark: dark)
  }
  func finish() { context?.completeRequest(returningItems: nil) }
  func load() {
    error = ""
    // Look through every input item: some apps put the link in a later item than the text.
    let attachments = (context?.inputItems ?? []).compactMap { $0 as? NSExtensionItem }
      .flatMap { item in (item.attachments ?? []).map { (item, $0) } }
    guard
      // Prefer a URL attachment: some apps share descriptive text before the link.
      let (item, provider) = attachments.first(where: {
        $0.1.hasItemConformingToTypeIdentifier(UTType.url.identifier)
      })
        ?? attachments.first(where: {
          $0.1.hasItemConformingToTypeIdentifier(UTType.plainText.identifier)
        })
    else {
      error = "Choose a web link to save."
      return
    }
    title = item.attributedContentText?.string ?? provider.suggestedName ?? ""
    let type =
      provider.hasItemConformingToTypeIdentifier(UTType.url.identifier)
      ? UTType.url : UTType.plainText
    provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { value, _ in
      let raw = (value as? URL)?.absoluteString ?? (value as? String) ?? ""
      Task { @MainActor in
        guard URLKeys.canOpenOnPhone(raw), let root = TablaIntake.Group.root else {
          error = "Couldn’t read this link or access Tabla."
          return
        }
        url = raw
        let queue = IntakeQueue(root: root)
        do {
          if ShareKey.isShareLink(
            raw,
            hosts: Tabla.shareLinkHosts
              + (UserDefaults(suiteName: TablaIntake.Group.id)?.stringArray(
                forKey: "shareHostHistory") ?? []))
          {
            try queue.handoff(raw)
            handed = true
            return
          }
          if title.isEmpty || title == raw { title = URL(string: raw)?.host ?? "" }
          if FileManager.default.fileExists(atPath: queue.index.path) {
            destinations = try JSON.decode(SpacesIndex.self, from: Data(contentsOf: queue.index))
              .targets
          }
          ready = true
        } catch { self.error = "Couldn’t access Tabla. Open the app and retry." }
      }
    }
  }
  func save() {
    busy = true
    defer { busy = false }
    do {
      guard let root = TablaIntake.Group.root, !selection.isEmpty else {
        throw CocoaError(.fileWriteUnknown)
      }
      try IntakeQueue(root: root).save(
        ShareIntakeItem(url: url, title: title, target: selection, id: id))
      finish()
    } catch { self.error = "Couldn’t save the link. Check available storage and retry." }
  }
}

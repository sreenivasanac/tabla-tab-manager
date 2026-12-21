import Network
import SwiftUI
import TablaCore
import TablaIntake
import TablaSync

@main struct TablaApp: App {
  @State private var model: Phone?
  @State private var failure = ""
  @Environment(\.scenePhase) var phase
  var body: some Scene {
    WindowGroup {
      if let model {
        Root(phone: model).onChange(of: phase, initial: true) { _, value in
          if value == .active { model.refresh() }
        }
      } else if !failure.isEmpty {
        ContentUnavailableView {
          Label("Couldn’t open Tabla", systemImage: "exclamationmark.triangle")
        } description: {
          Text(failure)
        } actions: {
          Button("Retry") { load() }
        }
      } else {
        ProgressView().task { load() }
      }
    }
  }
  func load() {
    do {
      guard let group = TablaIntake.Group.root else { throw CocoaError(.fileReadNoPermission) }
      let root = URL.applicationSupportDirectory
      try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
      model = Phone(store: try Store(root: root), queue: IntakeQueue(root: group))
    } catch { failure = error.localizedDescription }
  }
}
@Observable @MainActor final class Phone {
  let store: Store
  let queue: IntakeQueue
  var status = "On device"
  var message = ""
  var folder = ""
  var shareLink = ""
  var showPreview = false
  var showUnlock = false
  var busy = false
  var damaged = 0
  var failed = [ShareIntakeItem]()
  var undo: (String, () -> Void)?
  var last: Date?
  private var timer: Task<Void, Never>?
  private var retry: Task<Void, Never>?
  private var primary = SyncRetry()
  private var drive = SyncRetry()
  private var retryOrigin: String?
  var keyAccount: String { "library-key:" + store.keyScope }
  private var again = false
  private let monitor = NWPathMonitor()
  init(store: Store, queue: IntakeQueue) {
    self.store = store
    self.queue = queue
    monitor.pathUpdateHandler = { [weak self] path in
      if path.status == .satisfied { Task { @MainActor in self?.refresh() } }
    }
    monitor.start(queue: DispatchQueue(label: "Tabla network"))
  }
  var library: Library { store.library }
  func server() throws -> Server {
    guard let origin = store.origin, let data = try Vault.read(origin),
      let token = String(data: data, encoding: .utf8), !token.isEmpty
    else { throw Issue.http(401) }
    return try Server(origin, token: token)
  }
  func change(_ body: () throws -> Void) {
    do {
      try body()
      try store.index(queue)
      refresh()
    } catch { message = error.localizedDescription }
  }
  func refresh(scheduled: Bool = false) {
    retry?.cancel()
    var intakeFailure: Error?
    do {
      if !showPreview, let link = try queue.takeShare() {
        shareLink = link
        showPreview = true
      }
    } catch { intakeFailure = error }
    do {
      try store.drain(queue)
      failed = try queue.items(failed: true)
      damaged = try queue.quarantinedCount()
    } catch {
      intakeFailure = error
    }
    if busy {
      again = true
      return
    }
    busy = true
    Task {
      defer {
        busy = false
        if again {
          again = false
          refresh()
        }
      }
      if retryOrigin != store.origin {
        last = nil
        primary = SyncRetry()
        retryOrigin = store.origin
      }
      let key = try? Vault.read(keyAccount)
      if store.origin != nil && primary.ready(at: Date(), scheduled: scheduled) {
        status = "Syncing"
        do {
          try await store.sync(server(), key: key)
          primary.record(nil)
          last = Date()
        } catch { primary.record(error) }
      }
      if drive.ready(at: Date(), scheduled: scheduled) {
        do {
          folder = try await FolderAccess.run(store: store, key: key) ?? ""
          drive.record(nil)
        } catch {
          drive.record(error)
          folder = error.localizedDescription
        }
      }
      do { try store.index(queue) } catch { intakeFailure = error }
      if let deadline = [primary.deadline, drive.deadline].compactMap({ $0 }).min() {
        retry = Task {
          try? await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow)))
          if !Task.isCancelled { refresh(scheduled: true) }
        }
      }
      if let problem = primary.problem ?? drive.problem ?? intakeFailure {
        status = store.locked ? "Locked" : store.disableOffered ? "Paused" : (problem is URLError ? "Offline" : "Retry")
        if case Issue.waiting = problem, !store.locked, !store.disableOffered { status = "Waiting for iCloud" }
        message = store.locked ? "Sync locked. Enter your passphrase or recovery key." : problem.localizedDescription
      } else {
        status = store.origin == nil && folder.isEmpty ? "On device" : "Synced"
        message = ""
      }
    }
  }
  func remove(_ type: EntityStore, _ id: String) {
    change {
      try store.patch(type, id, ["state": type == .spaces ? 1 : 2])
      timer?.cancel()
      undo = (
        type == .spaces
          ? "Space archived"
          : "Deleted “\(URLKeys.displayTitle(store.library.get(.tabs, id)?["title"]?.stringValue ?? "", store.library.get(.tabs, id)?["url"]?.stringValue ?? ""))”",
        { [weak self] in self?.change { try self?.store.patch(type, id, ["state": 0]) } }
      )
      timer = Task {
        try? await Task.sleep(for: .milliseconds(Tabla.undoToastMs))
        if !Task.isCancelled { undo = nil }
      }
    }
  }
}
struct Root: View {
  @Bindable var phone: Phone
  @AppStorage("theme") var theme = 0
  @AppStorage("mode") var mode = "Dark"
  @Environment(\.colorScheme) var scheme
  var body: some View {
    let style = Palette.presets[theme]
    let dark = mode == "Dark" || (mode == "System" && scheme == .dark)
    let colors = dark ? style.dark : style.light
    TabView {
      Tab("Spaces", systemImage: "square.grid.2x2") { NavigationStack { Spaces(phone: phone) } }
      Tab("Settings", systemImage: "gearshape") { NavigationStack { Settings(phone: phone) } }
      Tab("Search", systemImage: "magnifyingglass") { NavigationStack { Search(phone: phone) } }
    }.tint(Palette.color(colors[7])).preferredColorScheme(
      mode == "System" ? nil : (dark ? .dark : .light)
    )
    .environment(\.canvas, Palette.color(colors[dark ? 2 : 1])).environment(
      \.cell, Palette.color(colors[dark ? 3 : 2])
    )
    .environment(\.defaultMinListRowHeight, 52)
    .overlay(alignment: .bottom) {
      if let undo = phone.undo {
        HStack {
          Text(undo.0).lineLimit(1).truncationMode(.middle)
          Button("Undo") {
            phone.undo = nil
            undo.1()
          }
        }.padding().background(.regularMaterial, in: Capsule()).padding(.bottom, 82)
          .tint(Palette.color(colors[7]))
      }
    }
    .sheet(
      isPresented: $phone.showPreview,
      onDismiss: {
        phone.shareLink = ""
        // A second link shared while this preview was open waits in the queue: show it now.
        phone.refresh()
      }
    ) {
      ShareView(phone: phone)
    }
    .sheet(isPresented: $phone.showUnlock) { Unlock(phone: phone) }
    .onChange(of: mode, initial: true) { FolderAccess.defaults?.set(mode, forKey: "mode") }
    .onChange(of: theme, initial: true) { FolderAccess.defaults?.set(theme, forKey: "theme") }
  }
}
extension EnvironmentValues {
  @Entry var canvas = Color(uiColor: .systemGroupedBackground)
  @Entry var cell = Color(uiColor: .secondarySystemGroupedBackground)
}

// A sheet starts a separate presentation and needs its own tint and form backgrounds.
private struct ThemeRoles: DynamicProperty {
  @AppStorage("theme") var theme = 0
  @Environment(\.colorScheme) var scheme
  var dark: Bool { scheme == .dark }
  subscript(index: Int) -> Color {
    let preset = Palette.presets[theme]
    return Palette.color((dark ? preset.dark : preset.light)[index])
  }
}

struct SheetStack<Content: View>: View {
  private var roles = ThemeRoles()
  @ViewBuilder let content: () -> Content
  var body: some View {
    NavigationStack { content() }.tint(roles[7])
  }
}

struct SheetForm<Content: View>: View {
  private var roles = ThemeRoles()
  @ViewBuilder let content: () -> Content
  var body: some View {
    Form {
      Group { content() }.listRowBackground(roles[roles.dark ? 3 : 2])
    }
    .scrollContentBackground(.hidden).background(roles[roles.dark ? 2 : 1])
  }
}

private struct PrimaryAction: ViewModifier {
  @Environment(\.isEnabled) var enabled
  private var roles = ThemeRoles()
  func body(content: Content) -> some View {
    content.buttonStyle(.borderedProminent).tint(roles[7]).foregroundStyle(enabled ? roles[8] : Color.secondary)
  }
}

extension View {
  func tablaPrimary() -> some View { modifier(PrimaryAction()) }
}

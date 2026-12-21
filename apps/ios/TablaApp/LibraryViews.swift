import SafariServices
import SwiftUI
import TablaCore
import TablaIntake
import TablaSync

struct Spaces: View {
  let phone: Phone
  @State var filter = "All"
  @State var adding = false
  @State var collapsed = Set<String>()
  @State var askDisable = false
  @Environment(\.canvas) var canvas
  @Environment(\.cell) var cell
  var body: some View {
    let index = SpacesIndex(phone.library)
    let rows = index.spaces.filter {
      !$0.archived && (filter == "All" || $0.spaceKind == filter.lowercased())
    }
    let sections = index.sections(rows)
    List {
      Picker("Filter", selection: $filter) {
        ForEach(["All", "Work", "Knowledge"], id: \.self) { Text($0) }
      }.pickerStyle(.segmented).listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
      if !phone.message.isEmpty {
        Button {
          if phone.store.disableOffered {
            askDisable = true
          } else if phone.store.locked { phone.showUnlock = true } else { phone.refresh() }
        } label: {
          Label(phone.message, systemImage: phone.store.locked || phone.store.disableOffered ? "lock" : "arrow.clockwise")
        }.listRowBackground(cell)
        .confirmationDialog(
          "Turn encryption off on this iPhone?", isPresented: $askDisable, titleVisibility: .visible
        ) {
          Button("Turn encryption off") { phone.change { try phone.store.answerDisable(confirm: true) } }
          Button("Keep encryption on") { phone.change { try phone.store.answerDisable(confirm: false) } }
        } message: {
          Text("Only confirm if you turned encryption off on your computer. Until then this iPhone does not send edits.")
        }
      }
      if phone.damaged > 0 {
        VStack(alignment: .leading) {
          Text(phone.damaged == 1 ? "Tabla set aside 1 damaged save. Share that page again."
            : "Tabla set aside \(phone.damaged) damaged saves. Share those pages again.")
          Button("Dismiss") { phone.change { try phone.queue.acknowledgeDamage() } }
        }
          .listRowBackground(cell)
      }
      ForEach(phone.failed) { item in
        Section {
          Text(URLKeys.displayTitle(item.title, item.url)).font(.headline)
          Text(URLKeys.domainOf(item.url)).foregroundStyle(.secondary)
          Text(item.lastError ?? "Couldn’t save this link.")
          Button("Retry") { retry(item, item.targetSpaceId) }
          Menu {
            ForEach(index.targets) { s in Button(s.title) { retry(item, s.id) } }
          } label: {
            // Fill the row, insets included, so every tap Retry and Dismiss accept also opens this menu.
            Text("Pick another Space").multilineTextAlignment(.leading)
              .padding(.horizontal, 20).padding(.vertical, 11)
              .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading).contentShape(Rectangle())
          }.listRowInsets(EdgeInsets())
          Button("Dismiss", role: .destructive) {
            phone.change { try phone.queue.remove(item, failed: true) }
          }
        }.listRowBackground(cell)
      }
      if rows.isEmpty && index.spaces.contains(where: { !$0.archived }) {
        ContentUnavailableView(
          "No \(filter) spaces", systemImage: "line.3.horizontal.decrease",
          description: Text("Set a Space’s type from Edit Space, or choose All.")
        ).listRowBackground(Color.clear)
      } else if rows.isEmpty {
        ContentUnavailableView {
          Label("No spaces yet", systemImage: "square.grid.2x2")
        } description: {
          Text("Create a Space here, or connect a server to bring in your desktop library.")
        } actions: {
          Button("New space") { adding = true }.tablaPrimary()
          if phone.store.origin == nil {
            NavigationLink("Connect a server") { Settings(phone: phone) }
          }
        }.listRowBackground(Color.clear)
      }
      ForEach(sections.map { ($0.first?.groupId ?? "", $0) }, id: \.0) { name, list in
        Section {
          if !collapsed.contains(name) { ForEach(list) { s in SpaceRow(phone: phone, s: s) } }
        } header: {
          Button {
            if !collapsed.insert(name).inserted { collapsed.remove(name) }
          } label: {
            HStack {
              Text(list.first?.groupTitle ?? "Spaces").bold()
              Text("\(list.count)").foregroundStyle(.secondary)
              Spacer()
              Image(systemName: collapsed.contains(name) ? "chevron.right" : "chevron.down")
            }.foregroundStyle(.primary)
          }.buttonStyle(.plain)
        }.listRowBackground(cell)
      }
    }.textCase(nil).scrollContentBackground(.hidden).background(canvas).navigationTitle("Spaces")
      .refreshable { phone.refresh() }
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button {
            if phone.store.locked { phone.showUnlock = true } else { phone.refresh() }
          } label: {
            HStack {
              Circle().fill(
                phone.status == "Synced" ? .green : phone.status == "On device" ? .gray : .orange
              ).frame(width: 9)
              Text(phone.status).font(.subheadline)
            }
          }
        }
        ToolbarItem(placement: .primaryAction) {
          Menu("Add", systemImage: "plus") {
            Button("New Space") { adding = true }
            Button("Open share link") { phone.showPreview = true }
          }
        }
      }.sheet(isPresented: $adding) { EditSpace(phone: phone) }
  }
  func retry(_ item: ShareIntakeItem, _ target: String) {
    phone.change {
      var copy = item
      copy.targetSpaceId = target
      try phone.store.accept(copy)
      try phone.queue.remove(item, failed: true)
    }
  }
}
struct SpaceRow: View {
  let phone: Phone, s: Destination
  @State var rename = false
  @Environment(\.dynamicTypeSize) var textSize
  @Environment(\.colorScheme) var scheme
  var body: some View {
    NavigationLink {
      Detail(phone: phone, id: s.id)
    } label: {
      let layout = textSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 12))
      layout {
        Capsule().fill(Palette.space(s.color, dark: scheme == .dark)).frame(width: textSize.isAccessibilitySize ? 24 : 5, height: textSize.isAccessibilitySize ? 5 : 24)
          .accessibilityLabel(s.color)
        Text(s.title).lineLimit(1)
        Spacer()
        if s.spaceKind == "knowledge" {
          Text("Knowledge").font(.caption).fixedSize().padding(5).background(.tint.opacity(0.18), in: Capsule())
        }
        Text("\(s.tabCount)").foregroundStyle(.secondary)
      }
    }.swipeActions {
      if !s.archived { Button("Archive") { phone.remove(.spaces, s.id) } }
      Button("Rename") { rename = true }
    }.sheet(isPresented: $rename) {
      EditSpace(phone: phone, space: phone.library.spaces().first { $0.id == s.id })
    }
  }
}
struct EditSpace: View {
  let phone: Phone
  var space: Space?
  @State var original: Space?
  @State var name = ""
  @State var kind = "work"
  @State var choseKind = false
  @State var color = "blue"
  @Environment(\.dismiss) var dismiss
  var body: some View {
    SheetStack {
      SheetForm {
        TextField("Space name", text: $name)
        Picker("Space type", selection: Binding(get: { kind }, set: { kind = $0; choseKind = true })) {
          Text("Work").tag("work")
          Text("Knowledge").tag("knowledge")
        }
        Picker("Colour", selection: $color) {
          ForEach(Palette.colors, id: \.self) { Text($0.capitalized) }
        }
      }.navigationTitle(space == nil ? "New Space" : "Edit Space").navigationBarTitleDisplayMode(
        .inline
      )
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
        ToolbarItem(placement: .confirmationAction) {
          Button("Save") {
            phone.change {
              if let original {
                try phone.store.updateSpace(original, name: name, color: color, kind: kind)
              } else {
                try phone.store.create(name, color: color, kind: choseKind ? kind : nil)
              }
              dismiss()
            }
          }.disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
    }.onAppear {
      if original == nil, let space {
        original = space
        name = space.title
        kind = space.spaceKind
        color = space.color
      }
    }
  }
}
struct Detail: View {
  let phone: Phone, id: String
  @Environment(\.colorScheme) var scheme
  @Environment(\.dynamicTypeSize) var textSize
  @Environment(\.canvas) var canvas
  @Environment(\.cell) var cell
  @Environment(\.dismiss) var dismiss
  @State var editing = false
  @State var sharing = false
  @State var adding = false
  @State var address = ""
  @State var title = ""
  var body: some View {
    if let space = phone.library.spaces().first(where: { $0.id == id }) {
      let tabs = phone.library.tabs(of: id)
      List {
        Section {
          ForEach(tabs, id: \.id) { tab in LinkRow(phone: phone, tab: tab) }
            .onMove { from, to in
              var ids = tabs.map(\.id)
              ids.move(fromOffsets: from, toOffset: to)
              phone.change { try phone.store.reorder(ids) }
            }
        } header: {
          // At accessibility sizes the pill and the count stack rather than squeeze the count.
          let layout = textSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
          layout {
            Text(space.spaceKind.capitalized).fixedSize().padding(6).background(
              .tint.opacity(0.18), in: Capsule())
            Spacer(minLength: 0)
            Text("^[\(tabs.count) tab](inflect: true)").fixedSize(horizontal: false, vertical: true)
          }
        }
        .listRowBackground(cell)
        if tabs.isEmpty {
          ContentUnavailableView {
            Label("No tabs yet", systemImage: "link")
          } description: {
            Text("Add a link, or share a page from Safari.")
          } actions: {
            Button("Add link") { adding = true }.tablaPrimary()
          }.listRowBackground(Color.clear)
        }
      }.textCase(nil).scrollContentBackground(.hidden).background(canvas)
        .safeAreaInset(edge: .top) {
          Palette.space(space.color, dark: scheme == .dark).frame(height: 3)
        }
        .navigationTitle(space.title).toolbar {
          EditButton()
          Button("Add link", systemImage: "plus") { adding = true }
          Menu("Space options", systemImage: "ellipsis") {
            Button("Edit Space") { editing = true }
            Button("Share space…") { sharing = true }.disabled(phone.store.origin == nil)
            if space.state == 1 {
              Button("Unarchive") {
                phone.change { try phone.store.patch(.spaces, id, ["state": 0]) }
              }
            } else {
              Button("Archive Space") {
                phone.remove(.spaces, id)
                dismiss()
              }
            }
          }
        }.sheet(isPresented: $editing) { EditSpace(phone: phone, space: space) }
        .sheet(isPresented: $sharing) { ShareView(phone: phone, space: space) }
        .sheet(isPresented: $adding) {
          SheetStack {
            SheetForm {
              TextField("URL", text: $address).keyboardType(.URL).textInputAutocapitalization(
                .never
              ).autocorrectionDisabled()
              if !address.isEmpty && !URLKeys.canOpenOnPhone(address) {
                Text("Enter a complete http:// or https:// URL.").foregroundStyle(.red)
              }
              TextField("Title", text: $title)
            }
            .navigationTitle("Add link").toolbar {
              ToolbarItem(placement: .cancellationAction) { Button("Cancel") { adding = false } }
              ToolbarItem(placement: .confirmationAction) {
                Button("Save") {
                  phone.change {
                    try phone.store.accept(ShareIntakeItem(url: address, title: title, target: id))
                    adding = false
                    address = ""
                    title = ""
                  }
                }.disabled(!URLKeys.canOpenOnPhone(address))
              }
            }
          }
        }
    } else {
      ContentUnavailableView("Space unavailable", systemImage: "folder")
    }
  }
}
struct LinkRow: View {
  let phone: Phone, tab: TabRecord
  // Search results name the Space each tab is in; the Space detail already does.
  var space: Destination? = nil
  @State var open = false
  // The letter badge grows with Dynamic Type so the letter stays inside it.
  @ScaledMetric(relativeTo: .body) var badge = 32.0
  @Environment(\.colorScheme) var scheme
  var body: some View {
    let web = URLKeys.canOpenOnPhone(tab.url)
    let domain = URLKeys.domainOf(tab.url)
    let title = URLKeys.displayTitle(tab.title, tab.url)
    HStack {
      Button {
        if web { open = true }
      } label: {
        HStack {
          Text(String(domain.prefix(1)).uppercased()).frame(width: badge, height: badge).background(
            .tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 8))
          VStack(alignment: .leading) {
            Text(title).lineLimit(1)
            Text(web ? domain : "Opens on desktop only").font(.subheadline).foregroundStyle(
              .secondary
            ).lineLimit(1)
            if let space {
              let tint = Palette.space(space.color, dark: scheme == .dark)
              Text(space.title).font(.caption).lineLimit(1).padding(.horizontal, 8)
                .padding(.vertical, 2).foregroundStyle(tint).background(tint.opacity(0.16), in: Capsule())
            }
          }
          Spacer()
        }
      }.buttonStyle(.plain)
      Menu("Link actions", systemImage: "ellipsis") {
        if web, let url = URL(string: tab.url) { Link("Open in Safari", destination: url) }
        Button("Copy link") { UIPasteboard.general.string = tab.url }
        Menu("Move to") {
          ForEach(phone.library.spaces(includeArchived: false).filter { !$0.isTemporary }, id: \.id) { s in
            Button(s.title) {
              phone.change {
                try phone.store.patch(
                  .tabs, tab.id,
                  ["spaceId": .string(s.id), "tabGroupId": .null, "splitViewPairId": .null])
              }
            }
          }
        }
        Button("Delete", role: .destructive) { phone.remove(.tabs, tab.id) }
      }.labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
    }.frame(minHeight: 48).swipeActions {
      Button("Delete", role: .destructive) { phone.remove(.tabs, tab.id) }
    }
    .sheet(isPresented: $open) {
      if web, let url = URL(string: tab.url) { Safari(url: url).ignoresSafeArea() }
    }
  }
}
struct Safari: UIViewControllerRepresentable {
  let url: URL
  func makeUIViewController(context: Context) -> SFSafariViewController {
    SFSafariViewController(url: url)
  }
  func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
struct Search: View {
  let phone: Phone
  @State var query = ""
  @State var filter = "All"
  @Environment(\.canvas) var canvas
  @Environment(\.cell) var cell
  var body: some View {
    let spaces = SpacesIndex(phone.library).spaces.filter {
      filter == "Archived"
        ? $0.archived : (!$0.archived && (filter == "All" || filter.lowercased() == $0.spaceKind))
    }
    let ids = Set(spaces.map(\.id))
    let results = spaces.filter {
      query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)
    }
    let links = phone.library.liveTabs(includeArchived: true).filter {
      ids.contains($0.spaceId) && !query.isEmpty
        && ($0.title + " " + $0.url).localizedCaseInsensitiveContains(query)
    }
    List {
      Picker("Filter", selection: $filter) {
        ForEach(["All", "Work", "Knowledge", "Archived"], id: \.self) { Text($0) }
      }.pickerStyle(.segmented).listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
      if results.isEmpty && links.isEmpty { ContentUnavailableView.search(text: query) }
      Section("Spaces") { ForEach(results) { s in SpaceRow(phone: phone, s: s) } }
        .listRowBackground(cell)
      let byId = Dictionary(spaces.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
      Section("Tabs") {
        ForEach(links, id: \.id) { tab in LinkRow(phone: phone, tab: tab, space: byId[tab.spaceId]) }
      }
        .listRowBackground(cell)
    }.textCase(nil).scrollContentBackground(.hidden).background(canvas).navigationTitle("Search")
      .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Spaces and tabs")
  }
}

import SwiftUI
import TablaCore
import TablaIntake
import TablaSync

struct Settings: View {
  let phone: Phone
  @AppStorage("mode") var mode = "Dark"
  @AppStorage("theme") var theme = 0
  @State var origin = Tabla.syncDefaultServerUrl
  @State var token = ""
  @State var choosing = false
  @State var shares = [ActiveShare]()
  @State var error = ""
  // The server origin whose token this screen knows is in the Keychain.
  @State var savedOrigin: String?
  @State var forgetting = false
  @Environment(\.canvas) var canvas
  @Environment(\.cell) var cell
  @Environment(\.colorScheme) var scheme
  var body: some View {
    Form {
      Section("Tabla server") {
        TextField("Server URL", text: $origin).textInputAutocapitalization(.never)
          .autocorrectionDisabled().keyboardType(.URL).accessibilityIdentifier("origin")
        SecureField("Access token", text: $token).accessibilityIdentifier("token")
        if token.isEmpty, let saved = savedOrigin, saved == phone.store.origin, (try? Server(origin, token: ""))?.origin == saved { Text("Saved in Keychain").font(.caption) }
        Button("Save and test") {
          phone.change {
            let server = try Server(origin, token: token)
            // configure() can refuse a bound library; keep the old token until it accepts.
            try phone.store.configure(server)
            try Vault.save(server.origin, Data(token.utf8))
            var hosts = FolderAccess.defaults?.stringArray(forKey: "shareHostHistory") ?? []
            if let host = URL(string: server.origin)?.host, !hosts.contains(host) {
              hosts.append(host)
              FolderAccess.defaults?.set(hosts, forKey: "shareHostHistory")
            }
            savedOrigin = server.origin
            origin = server.origin
            token = ""
          }
        }.disabled(token.isEmpty || phone.busy)
        HStack {
          Button("Sync now") { phone.refresh() }
          Spacer()
          Text(phone.status).foregroundStyle(.secondary)
        }.disabled(phone.busy)
        if phone.store.blocked > 0 {
          Button("Retry blocked items") { phone.change { try phone.store.retryBlocked() } }
        }
        if let last = phone.last { Text("Synced \(last, style: .time)").font(.caption) }
        if !phone.message.isEmpty { Text(phone.message).foregroundStyle(.orange) }
        if phone.store.origin != nil {
          Button("Disconnect server") {
            phone.change {
              try phone.store.configure(nil)
              savedOrigin = nil
              shares = []
            }
          }
        }
      }.listRowBackground(cell)
      Section("iCloud Drive folder") {
        Text(
          "Mac folders store readable copies even when server encryption is on. Choose a private folder."
        )
        Button("Choose unencrypted folder…") { choosing = true }
        if !phone.folder.isEmpty {
          Text(phone.folder)
          Button("Disconnect folder") {
            FolderAccess.clear()
            phone.folder = ""
          }
        }
      }.listRowBackground(cell)
      Section("End-to-end encryption") {
        Text(
          phone.store.disableOffered
            ? "Paused · Another device turned encryption off"
            : phone.store.locked
              ? "Locked · Enter the passphrase or recovery key"
              : phone.store.encrypted ? "Unlocked" : "Off")
        if phone.store.disableOffered {
          Button("Turn encryption off on this iPhone") {
            phone.change { try phone.store.answerDisable(confirm: true) }
          }
          Button("Keep encryption on") {
            phone.change { try phone.store.answerDisable(confirm: false) }
          }
        }
        if phone.store.locked { Button("Unlock…") { phone.showUnlock = true } }
        if phone.store.encrypted {
          Button("Remove library from this iPhone…", role: .destructive) { forgetting = true }
        }
      }.listRowBackground(cell)
      .confirmationDialog(
        "Remove this library from this iPhone?", isPresented: $forgetting, titleVisibility: .visible
      ) {
        Button("Remove library", role: .destructive) {
          phone.change {
            // Remove the library first, so a failed write keeps its key, token and folder.
            // forgetLibrary() also turns folder sync off, so the folder cannot bring it back.
            let keyAccount = phone.keyAccount
            let serverOrigin = phone.store.origin
            try phone.store.forgetLibrary()
            FolderAccess.clear()
            phone.folder = ""
            Vault.delete(keyAccount)
            if let serverOrigin { Vault.delete(serverOrigin) }
            savedOrigin = nil
            shares = []
          }
        }
      } message: {
        Text("Edits not yet synced are lost. Use this when the original server is gone.")
      }
      Section("Share links") {
        Button("Open share link") { phone.showPreview = true }
        if phone.store.origin != nil { Button("Refresh active links") { fetch() } }
        ForEach(shares) { share in
          HStack {
            VStack(alignment: .leading) {
              Text(
                UserDefaults.standard.string(forKey: "shareTitle." + share.token) ?? "Shared Space")
              Text(String(share.token.prefix(8))).font(.caption)
              if let expiry = share.expiresAt {
                Text("Expires \(Date(timeIntervalSince1970:Double(expiry)/1000),style:.date)").font(
                  .caption)
              }
            }
            Spacer()
            Button("Revoke", role: .destructive) {
              Task {
                do {
                  try await phone.server().revoke(share.token)
                  fetch()
                } catch { self.error = error.localizedDescription }
              }
            }
          }
        }
        if !error.isEmpty { Text(error).foregroundStyle(.red) }
      }.listRowBackground(cell)
      Section("Appearance") {
        Picker("Mode", selection: $mode) {
          ForEach(["Dark", "Light", "System"], id: \.self) { Text($0) }
        }.pickerStyle(.segmented)
        Picker("Theme", selection: $theme) {
          ForEach(Palette.presets.indices, id: \.self) { i in Text(Palette.presets[i].name).tag(i) }
        }.id("\(theme)-\(scheme)")
      }.listRowBackground(cell)
    }.textCase(nil).navigationTitle("Settings").scrollContentBackground(.hidden).background(canvas)
      .onAppear {
        if let saved = phone.store.origin {
          savedOrigin = (try? phone.server()) != nil ? saved : nil
          origin = saved
          fetch()
        }
      }
      .sheet(isPresented: $choosing) {
        FolderPicker { url in
          phone.change {
            try FolderAccess.save(url)
            try phone.store.connectFolder()
          }
        }
      }
  }
  func fetch() {
    Task {
      do {
        shares = try await phone.server().shares()
        error = ""
      } catch { self.error = error.localizedDescription }
    }
  }
}
struct Unlock: View {
  let phone: Phone
  @Environment(\.dismiss) var dismiss
  @State var secret = ""
  @State var error = ""
  @State var busy = false
  @FocusState var focused: Bool
  var body: some View {
    SheetStack {
      SheetForm {
        Section {
          SecureField("Passphrase or recovery key", text: $secret).focused($focused)
        } footer: {
          Text(
            "Your library is end-to-end encrypted on another device. Enter its passphrase or recovery key to read and sync it here. Tabla keeps the key in this iPhone’s Keychain."
          )
        }
        if !error.isEmpty { Text(error).foregroundStyle(.red) }
        if busy { ProgressView() }
        Button {
          busy = true
          Task {
            defer { busy = false }
            do {
              let key = try await phone.store.unlock(secret)
              try Vault.save(phone.keyAccount, key)
              secret = ""
              dismiss()
              phone.refresh()
            } catch {
              self.error = "Couldn’t unlock this library. Check your passphrase or recovery key."
            }
          }
        } label: {
          Text("Unlock").frame(maxWidth: .infinity)
        }.tablaPrimary().listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
        .disabled(secret.isEmpty || busy)
      }.navigationTitle("Unlock sync").toolbar { Button("Cancel") { dismiss() } }
    }.onAppear { focused = true }
  }
}
struct ShareView: View {
  @Environment(\.colorScheme) var scheme
  let phone: Phone
  var space: Space?
  @State var days = Tabla.shareDefaultTtlDays
  @State var code = ""
  @State var link = ""
  @State var busy = false
  @State var error = ""
  @State var retryAt = Date.distantPast
  @State var needsCode = false
  // Whether the created link has a passcode, as sent: the field can change after the request.
  @State var linkHasCode = false
  @State var preview: TablaSync.Preview?
  @Environment(\.dismiss) var dismiss
  var body: some View {
    SheetStack {
      SheetForm {
        if let space {
          if link.isEmpty {
            Text(space.title)
            Picker("Expires in", selection: $days) {
              ForEach([1, 7, 30, 90, 365], id: \.self) { day in Text("^[\(day) day](inflect: true)").tag(day) }
            }
            SecureField("Optional passcode (6+ characters)", text: $code).disabled(busy)
            TimelineView(.periodic(from: .now, by: 1)) { context in
              let seconds = Int(ceil(retryAt.timeIntervalSince(context.date)))
              if seconds > 0 { Text("Try again in \(seconds) seconds.") }
              Button {
                run()
              } label: {
                Text("Create link").frame(maxWidth: .infinity)
              }.tablaPrimary().listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
              .disabled(
                seconds > 0 || busy || (!code.isEmpty && code.count < Tabla.sharePasscodeMin))
            }
          } else {
            Section {
              Text(link).font(.footnote.monospaced()).lineLimit(2).truncationMode(.middle)
                .textSelection(.enabled)
              Text("Expires \(Date().addingTimeInterval(Double(days) * 86_400), style: .date)")
              Button("Copy link") { UIPasteboard.general.string = link }
              ShareLink(item: link)
            } footer: {
              Text(
                "The key is in the part of the link after #, so the server never sees this Space. Anyone with the full link can open it\(linkHasCode ? " with the passcode; send the passcode separately" : "")."
              )
            }
          }
        } else if let preview {
          HStack {
            Circle().fill(Palette.space(preview.color, dark: scheme == .dark)).frame(width: 12, height: 12)
            Text(preview.title).font(.headline)
          }
          Text("^[\(preview.links.count) tab](inflect: true)")
          if let expiry = preview.expiry { Text("Expires \(expiry, style: .date)") }
          Button("Import into Tabla") {
            phone.change {
              try phone.store.create(preview.title, color: preview.color, links: preview.links)
              dismiss()
            }
          }
          ForEach(preview.links.indices, id: \.self) { index in
            let (url, title) = preview.links[index]
            VStack(alignment: .leading) {
              Text(URLKeys.displayTitle(title, url)).lineLimit(1)
              if !title.isEmpty { Text(URLKeys.domainOf(url)).foregroundStyle(.secondary) }
            }
          }
        } else {
          if needsCode {
            SecureField("Passcode", text: $code)
          } else {
            SecureField("Paste a Tabla link", text: $link).textInputAutocapitalization(.never)
          }
          TimelineView(.periodic(from: .now, by: 1)) { context in
            let seconds = Int(ceil(retryAt.timeIntervalSince(context.date)))
            if seconds > 0 { Text("Try again in \(seconds) seconds.") }
            Button(needsCode ? "Unlock" : "Open") { run() }.disabled(
              seconds > 0 || busy || link.isEmpty || (needsCode && code.isEmpty))
          }
        }
        if busy { ProgressView() }
        if !error.isEmpty { Text(error).foregroundStyle(.red) }
      }.navigationTitle(space == nil ? "Shared Space" : "Share space").toolbar {
        Button("Done") { dismiss() }
      }
    }.onAppear {
      if space == nil && !phone.shareLink.isEmpty {
        link = phone.shareLink
        run()
      }
    }
  }
  func run() {
    guard Date() >= retryAt, !busy else { return }
    busy = true
    error = ""
    Task {
      defer { busy = false }
      do {
        if let space {
          let passcode = code
          link = try await phone.server().share(
            space, tabs: phone.library.tabs(of: space.id), days: days, passcode: passcode)
          linkHasCode = !passcode.isEmpty
          if let token = URL(string: link)?.lastPathComponent {
            UserDefaults.standard.set(space.title, forKey: "shareTitle." + token)
          }
        } else {
          preview = try await Server.preview(link, passcode: code)
          needsCode = preview == nil
        }
      } catch Issue.retryAfter(let delay) {
        retryAt = Date().addingTimeInterval(Double(delay))
      } catch { self.error = error.localizedDescription }
    }
  }
}

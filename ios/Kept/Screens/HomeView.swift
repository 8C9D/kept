import SwiftUI
import UniformTypeIdentifiers

/// Home, per spec §7.1: capture up top, then the receipt list, newest
/// purchase first, paged as it scrolls. Pending receipts carry an amber
/// badge and are counted in the header - visible and slightly annoying,
/// per spec §5.2a.
///
/// Search, sort and the filters - status, category, payment method and
/// receipt-date range (2026-08-26) - are all server-side and travel
/// through the same keyset paging: the screen never re-orders or
/// re-filters rows it already has, because that would disagree with the
/// next page.
///
/// A running-totals block sits below the outbox (proposal #3, 2026-08-28):
/// confirmed-only count, total spent, total HST for the current filter,
/// re-fetched whenever the filter changes - see `summarySection`'s own
/// comment for how it reconciles with the pending badge in `listHeader`
/// below, which is a different, whole-account number by design.
struct HomeView: View {
    @EnvironmentObject private var session: SessionController
    @EnvironmentObject private var outbox: OutboxController
    @StateObject private var model: ReceiptListModel
    @ObservedObject private var options: ReceiptOptionsStore
    /// The person's two privacy choices (2026-12-01). Read here for one
    /// thing: whether the server says they have never been asked, which
    /// sends Capture and Import to the choices screen instead.
    @ObservedObject private var privacy: PrivacyChoicesStore
    #if DEBUG
    @State private var showServerSettings = false
    #endif
    @State private var showCaptureFlow = false
    @State private var showConfirmQueue = false
    /// Pushes the export screen (2026-08-28 - see Export/ExportView.swift
    /// for why this exists at all).
    @State private var showExport = false
    /// Pushes the manage-values screen (2026-09-01).
    @State private var showManageValues = false
    /// Pushes the Privacy screen (2026-12-01).
    @State private var showPrivacySettings = false
    /// The one-time privacy choices screen, while it is up (2026-12-01).
    @State private var showPrivacyChoices = false
    /// Whether the list itself is on screen, with nothing pushed over it.
    /// The choices screen only ever opens on its own from here
    /// (`shouldPresentPrivacyChoices`).
    @State private var rootIsVisible = false
    /// Whether the PDF file importer is up (2026-09-01). Multiple
    /// selection is allowed on purpose: the case this exists for is a
    /// folder of emailed receipts, not one attachment.
    @State private var showPDFImporter = false
    /// The picked files, while their import runs.
    @State private var pdfImportRequest: PDFImportRequest?
    /// Why the file picker itself failed, if it did - rare (a document
    /// provider erroring), and stated rather than dropped.
    @State private var pdfImportPickerError: String?

    /// Wraps the picked URLs so they can drive a `sheet(item:)`.
    private struct PDFImportRequest: Identifiable {
        let urls: [URL]
        var id: String { urls.map(\.absoluteString).joined(separator: "|") }
    }
    /// Whether the receipt-date range sheet is up. A sheet because a
    /// DatePicker cannot live inside the toolbar Menu that opens it.
    @State private var showDateRangeFilter = false
    /// The needs-attention item a discard confirmation is showing for.
    @State private var discardCandidate: OutboxController.Entry?
    /// The confirm form reopened over a queued item the server refused
    /// (2026-10-31), while it is up.
    @State private var correctionForm: ConfirmReceiptModel?
    /// Coalesces list reloads while the outbox drains a batch: eighty
    /// receipts landing server-side must not mean eighty full list
    /// reloads under the user's thumb (reviewer finding).
    @State private var listReloadDebounce: Task<Void, Never>?
    /// Whether the account-deletion confirmation is up. Deliberately not
    /// derived from any session state: the dialog is a question, and the
    /// answer is what starts anything.
    @State private var confirmingAccountDeletion = false

    /// Kept only to hand onward to the capture, confirm, and detail flows.
    private let api: APIClient
    private let eventLogger: EventLogger

    init(api: APIClient, options: ReceiptOptionsStore, privacy: PrivacyChoicesStore, eventLogger: EventLogger) {
        _model = StateObject(wrappedValue: ReceiptListModel(api: api, eventLogger: eventLogger))
        self.api = api
        self.eventLogger = eventLogger
        self.options = options
        self.privacy = privacy
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    captureButton
                }

                outboxSection

                summarySection

                Section {
                    nonLoadedContent
                } header: {
                    listHeader
                }

                // Proposal #9 (2026-08-28): sticky month section headers -
                // one Section per contiguous run of receipts sharing a
                // purchase month (ReceiptMonthGrouping.swift), a rendering
                // pass over what the server already ordered and paged,
                // never a re-sort. `.listStyle(.plain)` below is what
                // makes these headers STICK while scrolling, rather than
                // scrolling away with the rows underneath them.
                if case .loaded = model.phase {
                    ForEach(ReceiptMonthGrouping.sections(of: model.receipts)) { section in
                        Section {
                            ForEach(section.receipts) { receipt in
                                receiptRow(receipt)
                            }
                        } header: {
                            Text(section.heading)
                        }
                    }
                    nextPageFooter
                }
            }
            // `.plain` (UITableView.Style.plain under the hood) is what
            // gives SwiftUI section headers their sticky/pinned behaviour
            // while scrolling; `.insetGrouped`/`.grouped` sections scroll
            // away with their rows instead. Proposal #9 explicitly asks
            // for sticky month headers, so this is set deliberately rather
            // than left to whatever the ambient default resolves to.
            .listStyle(.plain)
            .modifier(PrivacyScreens(
                privacy: privacy,
                showSettings: $showPrivacySettings,
                showChoices: $showPrivacyChoices,
                rootIsVisible: $rootIsVisible,
                shouldPresentChoices: shouldPresentPrivacyChoices,
                onSignOut: { session.signOut() }
            ))
            .navigationTitle("Kept")
            .searchable(
                text: $model.searchText,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: "Vendor, category, or notes"
            )
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    sortAndFilterMenu
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        // Development only - see SignInView for the reasoning.
                        #if DEBUG
                        Button("Server settings") {
                            showServerSettings = true
                        }
                        #endif
                        // Least destructive first, same rule the
                        // buttons below already follow: these change
                        // nothing about existing receipts, so they sit
                        // above Sign out and Delete account rather than
                        // among them.
                        //
                        // Import is above Export because it is the one
                        // that ADDS receipts, which is what this screen is
                        // mostly for (2026-09-01: spec §6A consequence 2 -
                        // "the email backlog is a folder of PDFs").
                        Button {
                            // An import uploads receipts as surely as a
                            // capture does, so it waits on the same
                            // one-time question (2026-12-01).
                            if privacy.needsChoices {
                                showPrivacyChoices = true
                            } else {
                                showPDFImporter = true
                            }
                        } label: {
                            Label("Import PDF…", systemImage: "doc.badge.plus")
                        }
                        Button {
                            showExport = true
                        } label: {
                            Label("Export", systemImage: "square.and.arrow.up")
                        }
                        // Housekeeping over the person's own reusable
                        // values (2026-09-01) - below Export because it is
                        // the rarer errand, above Sign out because it is
                        // still a harmless one.
                        Button {
                            showManageValues = true
                        } label: {
                            Label("Manage values", systemImage: "tag")
                        }
                        // The two privacy choices, the privacy policy and
                        // support (2026-12-01, Guidelines 5.1.1 and
                        // 5.1.2(i)). Harmless, so above Sign out.
                        Button {
                            showPrivacySettings = true
                        } label: {
                            Label("Privacy", systemImage: "hand.raised")
                        }
                        Button("Sign out", role: .destructive) {
                            session.signOut()
                        }
                        // App Store Guideline 5.1.1(v): an app that creates
                        // accounts must let a person delete theirs from inside
                        // it. It sits beside Sign out because that is where
                        // someone looks for "I am done with this app", and it is
                        // last so the tap above it is the harmless one.
                        Button("Delete account", role: .destructive) {
                            confirmingAccountDeletion = true
                        }
                        .disabled(session.accountDeletion == .inProgress)
                    } label: {
                        Label("More", systemImage: "ellipsis.circle")
                    }
                }
            }
            .navigationDestination(for: Receipt.self) { receipt in
                ReceiptDetailView(api: api, options: options, eventLogger: eventLogger, receipt: receipt) {
                    // Follows the same refresh path every other mutation
                    // that can change the list already does (below, and
                    // the confirm queue's own completion) - a full first-
                    // page reload rather than surgically removing one row,
                    // so a deleted receipt cannot linger as a stale row.
                    await model.loadFirstPage()
                }
            }
            .navigationDestination(isPresented: $showExport) {
                ExportView(api: api, eventLogger: eventLogger)
            }
            .navigationDestination(isPresented: $showManageValues) {
                ManageValuesView(api: api, options: options)
            }
            // Files, iCloud Drive, or whatever document provider holds the
            // emailed receipts. `.pdf` only: this import reads a text
            // layer or renders a page, and neither is a thing a .docx or a
            // .jpg has (a photograph already has the Capture button).
            .fileImporter(
                isPresented: $showPDFImporter,
                allowedContentTypes: [.pdf],
                allowsMultipleSelection: true
            ) { result in
                switch result {
                case .success(let urls) where !urls.isEmpty:
                    pdfImportRequest = PDFImportRequest(urls: urls)
                case .success:
                    // Nothing picked - the person cancelled, which needs
                    // no screen.
                    break
                case .failure(let error):
                    pdfImportPickerError = error.localizedDescription
                }
            }
            .sheet(item: $pdfImportRequest) { request in
                PDFImportView(outbox: outbox, options: options, urls: request.urls) { didImportAnything in
                    pdfImportRequest = nil
                    if didImportAnything {
                        Task { await model.loadFirstPage() }
                    }
                }
            }
            .alert(
                "Those files could not be opened",
                isPresented: Binding(
                    get: { pdfImportPickerError != nil },
                    set: { if !$0 { pdfImportPickerError = nil } }
                )
            ) {
                Button("OK", role: .cancel) { pdfImportPickerError = nil }
            } message: {
                Text(pdfImportPickerError ?? "")
            }
            .task {
                await model.loadFirstPage()
            }
            // Beside the list, never in front of it: the filter menu's
            // category list fills in when this lands, and every screen
            // works without it.
            .task {
                await options.refresh()
            }
            // The search debounce. `.task(id:)` cancels and restarts on
            // every keystroke, so only the last one outlives the sleep -
            // typing "coffee" costs one request, not six. The run at
            // appearance reaches applySearch with an unchanged term,
            // which the model treats as a no-op.
            .task(id: model.searchText) {
                do {
                    try await Task.sleep(for: .milliseconds(350))
                } catch {
                    return
                }
                await model.applySearch()
            }
            .refreshable {
                await model.loadFirstPage()
            }
            // Anchored to the List rather than to the menu button, for the
            // reason the dialogs below are: the toolbar Menu that raises
            // this closes on tap, and a presentation modifier attached to
            // a control that has gone away is fragile ground.
            .sheet(isPresented: $showDateRangeFilter) {
                DateRangeFilterSheet(
                    initialFrom: model.query.from,
                    initialTo: model.query.to
                ) { from, to in
                    await model.setDateRange(from: from, to: to)
                }
            }
            #if DEBUG
            .sheet(isPresented: $showServerSettings) {
                ServerSettingsView()
            }
            #endif
            .fullScreenCover(isPresented: $showCaptureFlow) {
                CaptureFlowView(
                    api: api,
                    outbox: outbox,
                    options: options,
                    privacy: privacy,
                    eventLogger: eventLogger
                ) { didChangeAnything in
                    showCaptureFlow = false
                    if didChangeAnything {
                        Task { await model.loadFirstPage() }
                    }
                }
                // The scan and the typing on this cover exist nowhere else.
                .holdsSession()
            }
            .fullScreenCover(item: $correctionForm) { form in
                NavigationStack {
                    ConfirmReceiptView(
                        model: form,
                        options: options,
                        eventLogger: eventLogger,
                        // The correction went to the outbox; the drain
                        // takes it from here, and the row follows.
                        onSaved: { correctionForm = nil },
                        onSetAside: { correctionForm = nil }
                    )
                }
                .holdsSession()
            }
            // Each receipt the outbox lands server-side turns a queued row
            // here into a real pending receipt there; refresh - debounced,
            // so a draining batch coalesces into one reload at the end
            // instead of one per receipt - and the person watches the
            // queue drain into the list.
            .onChange(of: outbox.serverConfirmedCount) {
                listReloadDebounce?.cancel()
                listReloadDebounce = Task {
                    try? await Task.sleep(for: .milliseconds(600))
                    guard !Task.isCancelled else { return }
                    await model.loadFirstPage()
                }
            }
            // Anchored to the List, not the outbox Section: a Section can
            // disappear (the queue draining empty) while its dialog is up,
            // and presentation modifiers on lazily-built containers are
            // fragile ground (reviewer finding).
            .confirmationDialog(
                "Discard this receipt?",
                isPresented: Binding(
                    get: { discardCandidate != nil },
                    set: { if !$0 { discardCandidate = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button("Discard receipt", role: .destructive) {
                    if let candidate = discardCandidate {
                        Task { await outbox.discardBlockedItem(id: candidate.id) }
                    }
                    discardCandidate = nil
                }
                Button("Keep it", role: .cancel) {
                    discardCandidate = nil
                }
            } message: {
                Text("Its scanned image is deleted from this phone and it never reaches your receipts. This cannot be undone.")
            }
            .fullScreenCover(isPresented: $showConfirmQueue) {
                ConfirmQueueCover(api: api, options: options, eventLogger: eventLogger) {
                    showConfirmQueue = false
                    Task {
                        await model.loadFirstPage()
                        // A confirm sitting is where new categories and
                        // payment methods get typed; pick them up.
                        await options.refresh()
                    }
                }
                .holdsSession()
            }
            // Anchored to the List for the same reason the discard dialog
            // above is: the toolbar Menu that raises it closes on tap, and a
            // presentation modifier attached to a control that has gone away
            // is fragile ground.
            .confirmationDialog(
                "Delete your account?",
                isPresented: $confirmingAccountDeletion,
                titleVisibility: .visible
            ) {
                Button("Delete account and all receipts", role: .destructive) {
                    Task { await session.deleteAccount() }
                }
                Button("Keep my account", role: .cancel) {}
            } message: {
                // Says what goes, and names the way to keep a copy first.
                // These are tax records: a dialog that only said "this
                // cannot be undone" would be true and still not enough.
                // Immediate and complete is what DELETE /api/me does (the
                // 2026-12-01 decision), and the one copy it does not reach,
                // the backups, is stated rather than hidden.
                Text("Your Kept account and every receipt in it, images included, are deleted immediately and completely. This cannot be undone. Copies in backups are deleted within about 30 days. To keep a copy, use More, then Export, first.")
            }
            .alert(
                session.accountDeletion.alertTitle,
                isPresented: Binding(
                    get: { session.accountDeletion.failureMessage != nil },
                    set: { if !$0 { session.clearAccountDeletionFailure() } }
                )
            ) {
                Button("OK", role: .cancel) {
                    session.clearAccountDeletionFailure()
                }
            } message: {
                // The reason in the server's or the transport's own words.
                // The title carries the fact that matters most, and it
                // differs: nothing was destroyed, or nobody can say.
                Text(session.accountDeletion.failureMessage ?? "")
            }
            .overlay {
                if session.accountDeletion == .inProgress {
                    // A deletion runs an Apple sheet and then a request; the
                    // list underneath must not look tappable in between.
                    ZStack {
                        Color.black.opacity(0.25).ignoresSafeArea()
                        CenteredProgressRow(label: "Deleting your account")
                            .padding()
                            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
                    }
                }
            }
            // Proposal #9's undo toast (2026-08-28): pinned to the bottom
            // of the screen via `.overlay`, deliberately NOT a row inside
            // the scrolling List - the brief's own wording is "a delete
            // that scrolls away should not be unrecoverable," and an
            // overlay is what keeps this visible and tappable through a
            // scroll of the list underneath it, where a row would scroll
            // away with everything else.
            .overlay(alignment: .bottom) {
                if let pending = model.pendingUndo {
                    UndoToast(label: pending.label) {
                        Task { await model.undoDelete() }
                    }
                    .padding(.horizontal)
                    .padding(.bottom, 12)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(.default, value: model.pendingUndo)
            // The toast's timeout: generous enough to be genuinely usable
            // (six seconds - a person swiping a phone one-handed needs
            // longer than a glance), tied to THIS pending undo's identity
            // via `.task(id:)` - a new delete, or a tap on Undo itself
            // (which clears `pendingUndo` before this task next runs),
            // cancels the sleep rather than dismissing a DIFFERENT undo's
            // toast early. This is the one timeout on the one toast this
            // proposal builds - see HomeView's own delete/undo design note
            // in the task report for why a second, independent recovery
            // path (a "recently deleted" screen) is out of this
            // proposal's stated scope.
            .task(id: model.pendingUndo) {
                guard model.pendingUndo != nil else { return }
                do {
                    try await Task.sleep(for: .seconds(6))
                } catch {
                    return
                }
                model.dismissUndo()
            }
            .alert(
                "Something went wrong",
                isPresented: Binding(
                    get: { model.actionError != nil },
                    set: { if !$0 { model.clearActionError() } }
                )
            ) {
                Button("OK", role: .cancel) {
                    model.clearActionError()
                }
            } message: {
                // The server's own words when there are any - most
                // pointedly 409 `restore_conflict`'s explanation of what
                // collided and what to do about it (spec: surface it
                // verbatim, never invent wording) - a transport failure's
                // otherwise.
                Text(model.actionError ?? "")
            }
        }
    }

    // MARK: - Privacy choices (2026-12-01)

    /// Whether the one-time choices screen should open on its own now: the
    /// server says the person has never been asked, and nothing else is up.
    ///
    /// Never over anything else, because replacing or stacking on a capture
    /// would cost the scan: the capture cover is the only copy of it. So the
    /// screen waits for Home to be idle, and Capture and Import - the two
    /// ways in to an upload - route here in the meantime. Whatever was
    /// started before the answer was known sends nothing to Anthropic and
    /// records nothing: both gates are closed until the server confirms a
    /// yes (`PrivacyChoicesStore`).
    private var shouldPresentPrivacyChoices: Bool {
        guard privacy.needsChoices, !showPrivacyChoices, rootIsVisible else { return false }
        #if DEBUG
        let settingsAreUp = showServerSettings
        #else
        let settingsAreUp = false
        #endif
        let somethingIsUp = showCaptureFlow
            || showConfirmQueue
            || correctionForm != nil
            || pdfImportRequest != nil
            || showPDFImporter
            || showDateRangeFilter
            || discardCandidate != nil
            || confirmingAccountDeletion
            || session.accountDeletion == .inProgress
            || settingsAreUp
        return !somethingIsUp
    }

    // MARK: - Sort and filter (server-driven; §7.1)

    /// One toolbar menu for the ordering and the two filters. The icon
    /// fills in while anything is narrowing the list, so rows missing on
    /// purpose never read as rows lost.
    private var sortAndFilterMenu: some View {
        Menu {
            Picker("Sort by", selection: binding(\.sort, apply: model.setSort)) {
                ForEach(ReceiptQuery.Sort.allCases) { sort in
                    Text(sort.label).tag(sort)
                }
            }
            .pickerStyle(.inline)

            Picker("Order", selection: binding(\.order, apply: model.setOrder)) {
                // Said in the sort key's own terms: "Newest first" on a
                // date, "Largest first" on an amount.
                Text(model.query.sort.orderLabel(.desc)).tag(ReceiptQuery.Order.desc)
                Text(model.query.sort.orderLabel(.asc)).tag(ReceiptQuery.Order.asc)
            }
            .pickerStyle(.inline)

            Picker("Show", selection: binding(\.status, apply: model.setStatus)) {
                Text("All receipts").tag(ReceiptStatus?.none)
                Text("Pending only").tag(ReceiptStatus?.some(.pending))
                Text("Confirmed only").tag(ReceiptStatus?.some(.confirmed))
            }
            .pickerStyle(.inline)

            reusableValueFilter(
                name: "Category",
                anyLabel: "Any category",
                unavailableLabel: "Categories unavailable",
                icon: "tag",
                values: options.options.categories,
                selection: binding(\.category, apply: model.setCategory)
            )

            reusableValueFilter(
                name: "Payment",
                anyLabel: "Any payment method",
                unavailableLabel: "Payment methods unavailable",
                icon: "creditcard",
                values: options.options.paymentMethods,
                selection: binding(\.paymentMethod, apply: model.setPaymentMethod)
            )

            Button {
                showDateRangeFilter = true
            } label: {
                // The applied range on the control that opens it, so a
                // narrowed list says so without opening anything.
                Label(model.query.dateRangeLabel(), systemImage: "calendar")
            }

            if model.query.isFiltering {
                Divider()
                Button("Clear filters") {
                    Task { await model.clearFilters() }
                }
            }
        } label: {
            Label(
                "Sort and filter",
                systemImage: model.query.isFiltering
                    ? "line.3.horizontal.decrease.circle.fill"
                    : "line.3.horizontal.decrease.circle"
            )
        }
    }

    /// The two free-text filters, which are the same control over
    /// different values: the person's own past categories and payment
    /// methods (GET /api/receipts/options).
    ///
    /// With no values there is nothing to pick from - which is either "no
    /// such value has ever been used" or a failed fetch, and those are
    /// different facts, so the failed one says so instead of looking like
    /// the empty one. One function rather than two near-identical ones, so
    /// the pair cannot drift.
    @ViewBuilder
    private func reusableValueFilter(
        name: String,
        anyLabel: String,
        unavailableLabel: String,
        icon: String,
        values: [String],
        selection: Binding<String?>
    ) -> some View {
        if !values.isEmpty {
            Menu {
                Picker(name, selection: selection) {
                    Text(anyLabel).tag(String?.none)
                    // Distinct, as the options route serves them.
                    ForEach(values, id: \.self) { value in
                        Text(value).tag(String?.some(value))
                    }
                }
                .pickerStyle(.inline)
            } label: {
                Label(selection.wrappedValue ?? name, systemImage: icon)
            }
        } else if options.lastFailure != nil {
            Label(unavailableLabel, systemImage: "exclamationmark.triangle")
        }
    }

    /// A read of the current query paired with the model call that changes
    /// it - one shape for all four controls, so none of them can quietly
    /// skip the restart-from-page-one the model does on every change.
    private func binding<Value>(
        _ path: KeyPath<ReceiptQuery, Value>,
        apply: @escaping (Value) async -> Void
    ) -> Binding<Value> {
        Binding(
            get: { model.query[keyPath: path] },
            set: { newValue in Task { await apply(newValue) } }
        )
    }

    // MARK: - Capture

    private var captureButton: some View {
        VStack(spacing: 8) {
            Button {
                // Never asked (2026-12-01): the question comes first.
                if privacy.needsChoices {
                    showPrivacyChoices = true
                } else {
                    showCaptureFlow = true
                }
            } label: {
                // An explicit HStack, not Label: inside a List, Label
                // reserves a leading icon column and renders left-shifted
                // (wave-4 device run, the owner's finding 2 - the label was
                // visibly off-center).
                HStack(spacing: 6) {
                    Image(systemName: "doc.viewfinder")
                    Text("Capture")
                }
                .font(.title3.weight(.semibold))
                .frame(maxWidth: .infinity)
                .padding(.vertical, 10)
            }
            .buttonStyle(.borderedProminent)
            .disabled(!DocumentScannerView.isSupported)

            if !DocumentScannerView.isSupported {
                // The simulator, in practice. A stated reason beats a
                // mysteriously dead button.
                Text("Scanning needs a device with a camera.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
            }
        }
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
    }

    // MARK: - Outbox (spec §7.4: queued items surface here, with status)

    @ViewBuilder
    private var outboxSection: some View {
        let hasNotes = outbox.otherAccountCount > 0
            || outbox.unreadableCount > 0
            || outbox.loadFailureNote != nil
            || outbox.drainFailureNote != nil
        if !outbox.entries.isEmpty || hasNotes {
            Section {
                ForEach(outbox.entries) { entry in
                    OutboxEntryRow(
                        entry: entry,
                        onRetry: { retry(entry) },
                        onCorrect: { correct(entry) },
                        onDiscard: { discardCandidate = entry }
                    )
                }
                outboxNotes
            } header: {
                Text("On this phone")
            }
        }
    }

    private func retry(_ entry: OutboxController.Entry) {
        if case .needsAttention = entry.status {
            Task { await outbox.retryBlockedItem(id: entry.id) }
        } else {
            outbox.externalTrigger()
        }
    }

    /// Reopens the confirm form over a refused item. When there is nothing
    /// to open, the controller has already said why on the row.
    private func correct(_ entry: OutboxController.Entry) {
        Task {
            guard let draft = await outbox.correctionDraft(forBlockedItem: entry.id) else { return }
            correctionForm = ConfirmReceiptModel(queued: draft) { [outbox] fields in
                try await outbox.correctBlockedItem(id: draft.itemId, with: fields)
            }
        }
    }

    /// Conditions about the queue as a whole, stated rather than implied.
    @ViewBuilder
    private var outboxNotes: some View {
        if let note = outbox.loadFailureNote {
            Text(note)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        if let note = outbox.drainFailureNote {
            Text(note)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        if outbox.unreadableCount > 0 {
            Text("\(outbox.unreadableCount) saved \(outbox.unreadableCount == 1 ? "receipt" : "receipts") could not be read from this phone's storage.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        if outbox.otherAccountCount > 0 {
            Text("\(outbox.otherAccountCount) \(outbox.otherAccountCount == 1 ? "receipt" : "receipts") captured under another account will upload when that account signs in.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    // MARK: - Running totals (proposal #3, 2026-08-28)

    /// GET /api/receipts/summary's confirmed-only totals for whatever
    /// filter `model.query` currently applies - count, total spent, total
    /// HST - with its own pending count stated separately, never folded
    /// into the money (the proposal's own named risk: "the number invites
    /// being read as a tax figure... a summary that quietly counted
    /// pending rows would disagree with the export"). Absent for three
    /// reasons that all render identically - nothing has loaded yet, the
    /// page itself failed, or the summary fetch alone failed - because
    /// this is pure enhancement over the list and never something a
    /// failure here should announce (ReceiptListModel.summary's own
    /// comment).
    ///
    /// **Reconciling this with `listHeader`'s pending badge below.** Two
    /// different questions, on purpose, not two numbers that happen to
    /// disagree: `model.pendingCount` (the header) is this ACCOUNT's total
    /// unconfirmed receipts, independent of any filter - the nag that
    /// opens the confirm queue, unchanged by 2026-08-28. `summary.pendingCount`
    /// here is pending rows WITHIN THE CURRENT FILTER - context for these
    /// particular totals, not a second nag. They read the same only when
    /// no filter is narrowing the list; the copy below says "in this view"
    /// precisely so the two never look like the same claim stated twice.
    @ViewBuilder
    private var summarySection: some View {
        if let summary = model.summary {
            Section {
                SummaryRow(summary: summary)
            }
        }
    }

    // MARK: - List

    private var listHeader: some View {
        HStack {
            Text("Receipts")
            Spacer()
            switch model.pendingCount {
            case .exact(0):
                EmptyView()
            case .exact(let count):
                // Tapping the badge opens the confirm queue (spec §6A):
                // the nag and the way to make it stop are the same control.
                Button {
                    showConfirmQueue = true
                } label: {
                    PendingBadge(text: "\(count) pending - confirm")
                }
                .buttonStyle(.plain)
            case .unknown:
                // The count could not be fetched; saying so beats quietly
                // implying zero.
                PendingBadge(text: "Pending count unavailable")
            }
        }
    }

    /// The header Section's content: the loading/empty/failed states, or
    /// nothing at all once loaded - the loaded rows live in their own
    /// per-month Sections now (proposal #9, `body` above), not here.
    @ViewBuilder
    private var nonLoadedContent: some View {
        switch model.phase {
        case .loading:
            CenteredProgressRow(label: "Loading receipts")

        case .empty:
            // Two different facts: an account with nothing in it, and a
            // filter set that happens to match nothing. Saying "no
            // receipts yet" over an active search would be a lie.
            if model.query.isFiltering {
                ContentUnavailableView(
                    "No matching receipts",
                    systemImage: "line.3.horizontal.decrease.circle",
                    description: Text("Nothing here matches the current search and filters.")
                )
                .listRowSeparator(.hidden)
            } else {
                ContentUnavailableView(
                    "No receipts yet",
                    systemImage: "doc.text",
                    description: Text("Receipts appear here once they are captured.")
                )
                .listRowSeparator(.hidden)
            }

        case .failed(let message):
            LoadFailureView(message: message) {
                await model.loadFirstPage()
            }

        case .loaded:
            EmptyView()
        }
    }

    /// One row, wherever its month section places it: the tap target
    /// (unchanged), the paging trigger (unchanged), and proposal #9's two
    /// swipe actions.
    ///
    /// **Swipe to delete** (trailing): no confirmation dialog - the swipe
    /// itself plus the tap on the revealed button is the deliberate act,
    /// matching ordinary iOS list conventions (Mail, Reminders) and the
    /// proposal's own framing: the undo toast this triggers (HomeView's
    /// overlay, below) is what makes the gesture SAFE, not a second "are
    /// you sure" step in front of it.
    ///
    /// **Swipe to confirm** (leading): offered ONLY when
    /// `receipt.canQuickConfirm` (ReceiptDisplay.swift) - a total the row
    /// is actually showing, which is also the total the swipe now saves.
    /// Not gated behind a dialog either, on the identical reasoning: the row
    /// already shows the vendor, date and total the person is confirming,
    /// the same amount of "looking" the web client's bulk-confirm button
    /// asks for before its own un-dialogued Confirm (web/src/views/
    /// ReceiptsTable.tsx).
    @ViewBuilder
    private func receiptRow(_ receipt: Receipt) -> some View {
        NavigationLink(value: receipt) {
            ReceiptRow(receipt: receipt)
        }
        .onAppear {
            Task { await model.loadMoreIfNeeded(after: receipt) }
        }
        .swipeActions(edge: .trailing) {
            Button(role: .destructive) {
                Task { await model.deleteReceipt(receipt) }
            } label: {
                Label("Delete", systemImage: "trash")
            }
        }
        .swipeActions(edge: .leading) {
            if receipt.canQuickConfirm {
                Button {
                    Task { await model.quickConfirmReceipt(receipt) }
                } label: {
                    Label("Confirm", systemImage: "checkmark")
                }
                .tint(.green)
            }
        }
    }

    @ViewBuilder
    private var nextPageFooter: some View {
        switch model.nextPage {
        case .idle:
            EmptyView()
        case .loading:
            CenteredProgressRow()
        case .failed(let message):
            LoadFailureView(message: "Couldn't load more: \(message)") {
                await model.retryLoadMore()
            }
        }
    }
}

// MARK: - Privacy screens (2026-12-01)

/// The Privacy screen push, the one-time choices cover, and the moment the
/// cover opens on its own - one modifier, so Home's body stays inside what
/// the type checker can manage.
private struct PrivacyScreens: ViewModifier {
    @ObservedObject var privacy: PrivacyChoicesStore
    @Binding var showSettings: Bool
    @Binding var showChoices: Bool
    @Binding var rootIsVisible: Bool
    /// `HomeView.shouldPresentPrivacyChoices`, re-read on every render.
    let shouldPresentChoices: Bool
    /// The menu's Sign out, for the choices screen's own copy of it.
    let onSignOut: () -> Void

    /// How long Home has to have been idle before the cover opens on its
    /// own. Long enough for a capture cover's dismissal to finish: UIKit
    /// refuses a presentation while another is still on its way out.
    private static let settleDelay: Duration = .milliseconds(600)

    func body(content: Content) -> some View {
        content
            // A pushed screen hides the list; coming back shows it again.
            .onAppear { rootIsVisible = true }
            .onDisappear { rootIsVisible = false }
            .navigationDestination(isPresented: $showSettings) {
                PrivacySettingsView(store: privacy)
            }
            // No way out but an answer the server confirms, or signing out:
            // Capture and Import wait on it.
            .fullScreenCover(isPresented: $showChoices) {
                PrivacyChoicesView(
                    store: privacy,
                    onSignOut: {
                        showChoices = false
                        onSignOut()
                    },
                    onFinished: { showChoices = false }
                )
                .interactiveDismissDisabled()
            }
            // Restarted whenever the answer changes, so anything opening in
            // the meantime cancels the wait rather than racing it.
            .task(id: shouldPresentChoices) {
                guard shouldPresentChoices else { return }
                do {
                    try await Task.sleep(for: Self.settleDelay)
                } catch {
                    return
                }
                showChoices = true
            }
    }
}

// MARK: - Rows

// Proposal #9's swipe-to-confirm gate lives on ReceiptDisplay.swift, next
// to the display rule it now reads (2026-09-01): the swipe saves what the
// row shows, so the gate asks whether the row is showing a total.

/// One receipt in the list: vendor and date on the left, amount on the
/// right, an amber badge when no human has confirmed the numbers yet.
/// Fields read the display rule (ReceiptDisplay): a pending row shows the
/// served merge, a confirmed one its record.
struct ReceiptRow: View {
    let receipt: Receipt

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 2) {
                if let vendor = receipt.displayVendor {
                    Text(vendor)
                } else {
                    // A stated absence, not a blank (spec §10A.1): the
                    // vendor was illegible or never captured.
                    Text("No vendor")
                        .italic()
                        .foregroundStyle(.secondary)
                }
                Text(ReceiptFormat.purchaseDate(receipt.displayPurchasedAt))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Spacer()

            VStack(alignment: .trailing, spacing: 4) {
                if let totalCents = receipt.displayTotalCents {
                    Text(ReceiptFormat.money(cents: totalCents, currency: receipt.currency))
                        .monospacedDigit()
                } else {
                    // A pending scan whose total the parser couldn't read:
                    // a stated absence until the confirm screen fills it.
                    Text("No total yet")
                        .font(.caption)
                        .italic()
                        .foregroundStyle(.secondary)
                }
                if receipt.status == .pending {
                    PendingBadge(text: "Pending")
                }
            }
        }
    }
}

/// One queued receipt waiting on this phone: when it was captured, where
/// it is in its journey, and - when it is stuck - the reason and the two
/// human actions (spec §7.4: status and a manual retry, never a silent
/// queue). Needs-attention rows get their reason in full; everything else
/// is a single calm line, because a healthy queue should read as "handled".
struct OutboxEntryRow: View {
    let entry: OutboxController.Entry
    let onRetry: () -> Void
    let onCorrect: () -> Void
    let onDiscard: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("Captured \(ReceiptFormat.captureMoment(entry.capturedAt))")
                Spacer()
                statusBadge
            }
            switch entry.status {
            case .waiting, .processing:
                EmptyView()
            case .waitingToRetry(let message):
                Text(message)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Button("Retry now", action: onRetry)
                    .font(.caption.weight(.medium))
                    .buttonStyle(.borderless)
            case .needsAttention(let message):
                Text(message)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                HStack(spacing: 16) {
                    Button("Retry", action: onRetry)
                    // Between the two: fixing it is the better answer to
                    // a refusal than either neighbour, and Discard stays
                    // the one farthest from a stray thumb.
                    if entry.canCorrect {
                        Button("Edit", action: onCorrect)
                    }
                    Button("Discard", role: .destructive, action: onDiscard)
                }
                .font(.caption.weight(.medium))
                .buttonStyle(.borderless)
            }
        }
        .font(.subheadline)
    }

    @ViewBuilder
    private var statusBadge: some View {
        switch entry.status {
        case .waiting:
            Text("Waiting to upload")
                .font(.caption2)
                .foregroundStyle(.secondary)
        case .processing:
            HStack(spacing: 4) {
                ProgressView()
                    .controlSize(.small)
                Text("Uploading")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        case .waitingToRetry:
            Text("Will retry")
                .font(.caption2)
                .foregroundStyle(.orange)
        case .needsAttention:
            PendingBadge(text: "Needs attention")
        }
    }
}

/// The running-totals block (proposal #3, 2026-08-28): count, total spent
/// and total HST for confirmed receipts in the CURRENT filter, with the
/// pending count in that same filter stated on its own line - never
/// blended into the money, per the proposal's own named risk ("the number
/// invites being read as a tax figure"). Plain text, not amber: this is a
/// read-only report, not a suggestion anyone confirms.
///
/// One line per currency (2026-10-31): amounts in two currencies do not add,
/// so a mixed filter shows both rather than a sum that means neither.
struct SummaryRow: View {
    let summary: ReceiptSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(summary.totalsByCurrency, id: \.currency) { totals in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(ReceiptFormat.money(cents: totals.totalCents, currency: totals.currency))
                        .font(.title3.weight(.semibold))
                        .monospacedDigit()
                    Text(receiptCountLabel(totals.count))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Text("HST \(ReceiptFormat.money(cents: totals.hstCents, currency: totals.currency))")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            // Stated every time a summary shows, zero included: this is
            // what keeps "confirmed only" a fact about the number above
            // rather than a caveat that only appears when it is bad news.
            Text(pendingCaveat)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func receiptCountLabel(_ count: Int) -> String {
        "· \(count) confirmed \(count == 1 ? "receipt" : "receipts") in this view"
    }

    private var pendingCaveat: String {
        summary.pendingCount == 0
            ? "No pending receipts in this view."
            : "Excludes \(summary.pendingCount) pending \(summary.pendingCount == 1 ? "receipt" : "receipts") in this view, not yet confirmed."
    }
}

/// The amber marker for unconfirmed state, shared by rows and the header
/// count. Amber, not red: pending is unfinished, not wrong (§10A.1 applies
/// the same reasoning to the confirm screen's arithmetic warning).
struct PendingBadge: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.caption2.weight(.medium))
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(.orange.opacity(0.18), in: Capsule())
            .foregroundStyle(.orange)
    }
}

/// The undo affordance for swipe-to-delete (proposal #9, 2026-08-28): a
/// toast pinned to the bottom of the screen via HomeView's `.overlay`,
/// which is what keeps it visible and tappable through a scroll of the
/// list underneath - "a delete that scrolls away should not be
/// unrecoverable" is the brief's own wording, and an overlay, unlike a row
/// inserted into the scrolling list content, never scrolls with it.
///
/// Wording matches the existing delete-confirmation dialog's honesty
/// (ReceiptDetailView: "the record and its image stay stored for tax
/// retention - they aren't erased") in miniature, shortened for a toast's
/// width rather than softened - the delete this undoes is soft
/// server-side (§10B) either way; the only difference the toast marks is
/// that THIS delete's undo is one tap away for a few seconds through
/// `POST /api/receipts/:id/restore` (server/src/routes/receipts.ts).
struct UndoToast: View {
    let label: String
    let onUndo: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("\(label) deleted")
                    .font(.subheadline.weight(.medium))
                Text("Kept for tax retention, not erased")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button("Undo", action: onUndo)
                .font(.subheadline.weight(.semibold))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
        .shadow(radius: 4)
    }
}

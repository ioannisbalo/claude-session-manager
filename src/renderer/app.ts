let terminalWrapper: TerminalWrapper;
let activeSessionId: string | null = null;
const sessions = new Map<string, SessionInfo>();
/** Task ids with a worktree operation running (create or remove). Guards on state, not on a button. */
const taskOpsInFlight = new Set<string>();

document.addEventListener('DOMContentLoaded', () => {
  const terminalPanel = document.getElementById('terminal-panel')!;
  const emptyState = document.getElementById('empty-state')!;

  terminalWrapper = new TerminalWrapper(terminalPanel);

  terminalWrapper.onInput((sessionId: string, data: string) => {
    window.api.sendInput(sessionId, data);
  });

  terminalWrapper.onResize((sessionId: string, cols: number, rows: number) => {
    window.api.resizeSession(sessionId, cols, rows);
  });

  initScheduleSave(() => {
    if (saveTimeout !== undefined) clearTimeout(saveTimeout);
    saveTimeout = window.setTimeout(async () => {
      if (hasPersistableState()) {
        await window.api.saveState(buildSavedState());
      }
    }, 500);
  });

  window.api.onSaveAndQuit(async () => {
    if (hasPersistableState()) {
      await window.api.saveState(buildSavedState());
    }
  });

  async function createNewSession(): Promise<void> {
    const session = await window.api.createSession();
    if (!session) return;

    sessions.set(session.id, session);
    renderSidebar();
    switchToSession(session.id);
    scheduleSave();
  }

  initSidebarResizer();

  /**
   * Create the tasks other tools dropped in the inbox. Saved before any message is retired, so a
   * crash re-imports rather than loses one; a message whose ticket already has a task is retired
   * without creating another.
   */
  window.api.onInboxTasks(async (messages) => {
    const imported: Task[] = [];
    const duplicates: Task[] = [];
    const retire: Array<[string, 'done' | 'rejected']> = [];
    for (const { file, raw } of messages) {
      const outcome = TaskLogic.importInboxTask(appState, raw, Date.now());
      if (outcome.kind === 'imported') imported.push(outcome.task);
      if (outcome.kind === 'duplicate') duplicates.push(outcome.task);
      retire.push([file, outcome.kind === 'invalid' ? 'rejected' : 'done']);
    }

    if (imported.length > 0) {
      // A backlog task added while Backlog is collapsed would arrive invisible.
      if (imported.some(t => t.status === 'backlog')) expandBacklog();
      renderSidebar();
      try {
        await window.api.saveState(buildSavedState());
      } catch (err) {
        // Keep the messages: the next launch imports them again, and the ticket check dedupes.
        showNotice(`Added ${imported.length} task(s) from the inbox, but saving failed: ${String(err)}`, 'error', 0);
        return;
      }
    }
    for (const [file, outcome] of retire) await window.api.finishInboxFile(file, outcome);

    const lines: string[] = [];
    for (const t of imported) lines.push(`Added ${t.ticketKey ? `${t.ticketKey} ` : ''}"${t.title}" to ${t.status === 'doing' ? 'Doing' : 'Backlog'}.`);
    for (const t of duplicates) lines.push(`${t.ticketKey} already has a task: "${t.title}".`);
    const rejected = retire.filter(([, o]) => o === 'rejected').map(([f]) => f);
    if (rejected.length > 0) lines.push(`Not a valid task, moved to inbox/rejected/: ${rejected.join(', ')}`);
    if (lines.length > 0) showNotice(lines.join('\n'), rejected.length > 0 ? 'warn' : 'info', rejected.length > 0 ? 0 : 6000);
  });

  window.api.onInboxRejected((files) => {
    showNotice(`Could not read ${files.join(', ')} from the task inbox; moved to inbox/rejected/.`, 'warn', 0);
  });

  // Attempt to restore previous state on startup. The inbox opens only after it, either way:
  // a task imported first would be replaced by the restored list.
  restoreState().then((restored) => {
    // Always render: the sections and their `+` buttons are the only way to
    // create a first task, so a fresh start must not leave the sidebar blank.
    renderSidebar();
    if (restored) {
      const firstId = getVisibleSessionOrder()[0];
      if (firstId) switchToSession(firstId);
    }
  }).catch(() => {
    // A failed restore must still leave a usable sidebar rather than a blank one.
    renderSidebar();
  }).finally(() => window.api.inboxReady());

document.getElementById('new-session-btn')!.addEventListener('click', createNewSession);
  document.getElementById('rename-session-btn')!.addEventListener('click', () => {
    if (!activeSessionId) return;
    // The active session's row may be hidden inside a collapsed task or the
    // collapsed Backlog, in which case the query below finds nothing and the
    // button looks dead. Reveal it first.
    const owner = getTaskForSession(activeSessionId);
    if (owner) {
      if (owner.collapsed) owner.collapsed = false;
      if (owner.status === 'backlog') expandBacklog();
      renderSidebar();
    }
    const nameSpan = document.querySelector(`#session-list li.active .session-name`) as HTMLSpanElement | null;
    if (nameSpan) startRename(activeSessionId, nameSpan);
  });
  window.api.onNewSession(createNewSession);
  window.api.onSwitchSession((sessionId: string) => {
    if (sessions.has(sessionId)) switchToSession(sessionId);
  });

  window.api.onOutput((sessionId: string, data: string) => {
    // Only the visible session is written; the rest accumulate in the main
    // process buffer and are replayed on switch.
    if (sessionId === terminalWrapper.sessionId) terminalWrapper.write(data);
  });

  window.api.onStateChange((sessionId: string, state: SessionStatus) => {
    const session = sessions.get(sessionId);
    if (session) {
      session.status = state;
      renderSidebar();
    }
  });

  // The old screen belongs to the replaced process. Cleared synchronously, before the new
  // process's first output arrives, which then repaints the resumed conversation.
  window.api.onSessionRestarted((sessionId: string) => {
    const session = sessions.get(sessionId);
    if (!session) return;
    session.status = 'idle';
    if (sessionId === terminalWrapper.sessionId) {
      terminalWrapper.switchTo(sessionId, '');
      const { cols, rows } = terminalWrapper.getDimensions();
      window.api.resizeSession(sessionId, cols, rows);
    }
    renderSidebar();
  });

  window.api.onRestartAllSessions(async () => {
    const result = await window.api.restartAllSessions();
    if (result.cancelled) return;
    const parts = [`Restarted ${result.restarted} session${result.restarted === 1 ? '' : 's'}.`];
    if (result.unknown > 0) {
      parts.push(
        `${result.unknown} ${result.unknown === 1 ? 'was' : 'were'} left running: restored before the app recorded ` +
        'conversation ids, so a restart would have to guess the conversation. Close and reopen them to switch.',
      );
    }
    showNotice(parts.join(' '), result.unknown > 0 ? 'warn' : 'info', result.unknown > 0 ? 0 : 4000);
  });

  window.api.onExit((sessionId: string) => {
    const session = sessions.get(sessionId);
    if (session) {
      session.status = 'done';
      renderSidebar();
    }
  });

  window.api.onNavSession((direction: 'next' | 'prev') => {
    const ids = getVisibleSessionOrder();
    if (ids.length < 2) return;
    const currentIndex = ids.indexOf(activeSessionId!);
    const next = direction === 'next'
      ? (currentIndex + 1) % ids.length
      : (currentIndex - 1 + ids.length) % ids.length;
    switchToSession(ids[next]);
  });

  function switchToSession(sessionId: string): void {
    activeSessionId = sessionId;
    window.api.setActiveSession(sessionId);

    terminalPanel.classList.add('visible');
    emptyState.style.display = 'none';

    window.api.getBuffer(sessionId).then((buffer: string) => {
      terminalWrapper.switchTo(sessionId, buffer);
      const { cols, rows } = terminalWrapper.getDimensions();
      window.api.resizeSession(sessionId, cols, rows);
    });

    renderSidebar();
  }


  function startRenameInput(
    nameSpan: HTMLSpanElement,
    currentName: string,
    onCommit: (newName: string) => void,
  ): void {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'session-rename-input';
    input.value = currentName;

    const commit = () => {
      if (!renameInProgress) return;   // blur after Enter must not run twice
      setRenameInProgress(false);
      const newName = input.value.trim();
      if (newName && newName !== currentName) onCommit(newName);
      renderSidebar();
    };

    input.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); setRenameInProgress(false); renderSidebar(); }
    });
    input.addEventListener('blur', commit);

    setRenameInProgress(true);
    nameSpan.textContent = '';
    nameSpan.appendChild(input);
    input.focus();
    input.select();
  }

  function startRename(sessionId: string, nameSpan: HTMLSpanElement): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    startRenameInput(nameSpan, session.name, (newName) => {
      session.name = newName;
      scheduleSave();
    });
  }


  function showCorrectionDropdown(dot: HTMLElement, sessionId: string, currentStatus: SessionStatus): void {
    document.querySelector('.correction-dropdown')?.remove();

    const allStates: SessionStatus[] = ['idle', 'working', 'needs-input', 'done'];
    const options = allStates.filter(s => s !== currentStatus);

    const dropdown = document.createElement('div');
    dropdown.className = 'correction-dropdown';

    const label = document.createElement('div');
    label.className = 'correction-label';
    label.textContent = `Showing: ${currentStatus}`;
    dropdown.appendChild(label);

    for (const state of options) {
      const btn = document.createElement('button');
      btn.className = `correction-option ${state}`;
      btn.textContent = state;
      btn.addEventListener('click', (e: MouseEvent) => {
        e.stopPropagation();
        window.api.correctState(sessionId, state);
        const session = sessions.get(sessionId);
        if (session) session.status = state;
        dropdown.remove();
        renderSidebar();
      });
      dropdown.appendChild(btn);
    }

    const rect = dot.getBoundingClientRect();
    dropdown.style.left = `${rect.right + 8}px`;
    dropdown.style.top = `${rect.top - 4}px`;
    document.body.appendChild(dropdown);

    const close = (e: MouseEvent) => {
      if (!dropdown.contains(e.target as Node)) {
        dropdown.remove();
        document.removeEventListener('click', close);
      }
    };
    setTimeout(() => document.addEventListener('click', close), 0);
  }

  // --- Drag-and-drop helpers ---

  function clearDropIndicators(): void {
    const list = document.getElementById('session-list')!;
    list.querySelectorAll('.drop-target-merge').forEach(el => {
      el.classList.remove('drop-target-merge');
    });
  }

  // --- Session <li> creation ---

  function createSessionLi(id: string, session: SessionInfo, indented: boolean): HTMLLIElement {
    const li = document.createElement('li');
    li.className = (id === activeSessionId ? 'active' : '') + (indented ? ' grouped-session' : '');
    li.setAttribute('draggable', 'true');
    li.dataset.sessionId = id;
    li.innerHTML = `
      <span class="status-dot ${session.status}"></span>
      <span class="session-name"></span>
      ${session.claudeSessionId ? '<button class="session-restart" title="Restart (resumes the conversation, picks up a Claude Code update)">⟳</button>' : ''}
      <button class="session-close" title="Close session">&times;</button>
    `;

    // Via textContent, never the template: a name containing '<' would
    // otherwise swallow the rest of the row and the querySelectors below
    // would return null.
    const nameEl = li.querySelector('.session-name') as HTMLSpanElement;
    nameEl.textContent = session.name;
    nameEl.title = session.cwd;

    const statusDot = li.querySelector('.status-dot') as HTMLElement;
    statusDot.addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      showCorrectionDropdown(e.target as HTMLElement, id, session.status);
    });

    li.addEventListener('click', (e: MouseEvent) => {
      if ((e.target as HTMLElement).classList.contains('session-close')) return;
      if ((e.target as HTMLElement).classList.contains('session-restart')) return;
      if ((e.target as HTMLElement).classList.contains('session-rename-input')) return;
      if ((e.target as HTMLElement).classList.contains('status-dot')) return;
      switchToSession(id);
    });

    li.querySelector('.session-restart')?.addEventListener('click', async () => {
      const outcome = await window.api.restartSession(id);
      if (outcome === 'refused') {
        showNotice('This session cannot be restarted: the app does not know which conversation it holds.', 'warn', 6000);
      }
    });

    li.querySelector('.session-close')!.addEventListener('click', async () => {
      await window.api.killSession(id);
      sessions.delete(id);
      detachSession(id);
      pruneDeadSessions();

      if (activeSessionId === id) {
        activeSessionId = null;
        terminalWrapper.sessionId = '';
        const remaining = getVisibleSessionOrder();
        if (remaining.length > 0) {
          switchToSession(remaining[0]);
        } else {
          terminalPanel.classList.remove('visible');
          emptyState.style.display = '';
        }
      }

      renderSidebar();
      scheduleSave();
    });

    // Drag events
    li.addEventListener('dragstart', (e: DragEvent) => {
      e.dataTransfer!.setData('text/plain', id);
      e.dataTransfer!.setData('application/x-session-id', id);
      e.dataTransfer!.effectAllowed = 'move';
      dragInProgress = true;
      li.classList.add('dragging');
    });

    li.addEventListener('dragend', () => {
      dragInProgress = false;
      li.classList.remove('dragging');
      clearDropIndicators();
      renderSidebar();
    });

    li.addEventListener('dragover', (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      clearDropIndicators();
      // Only a session that belongs to a task can receive a drop: dropping onto
      // a loose session has no task to join, and tasks are created explicitly.
      if (getTaskForSession(id)) li.classList.add('drop-target-merge');
    });

    li.addEventListener('dragleave', () => {
      li.classList.remove('drop-target-merge');
    });

    li.addEventListener('drop', (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      clearDropIndicators();
      const draggedId = e.dataTransfer!.getData('text/plain');
      if (!draggedId || !sessions.has(draggedId)) return;
      const target = getTaskForSession(id);
      if (!target) return;
      attachSessionToTask(draggedId, target.id);
      renderSidebar();
      scheduleSave();
    });

    return li;
  }

  // --- Render ---

  // --- Task detail modal ---

  const modal = document.getElementById('task-modal')!;
  const modalHeading = document.getElementById('task-modal-heading')!;
  const modalTitle = document.getElementById('task-modal-title') as HTMLInputElement;
  const modalDescription = document.getElementById('task-modal-description') as HTMLTextAreaElement;
  const modalType = document.getElementById('task-modal-type') as HTMLSelectElement;
  const modalTicket = document.getElementById('task-modal-ticket') as HTMLInputElement;
  const modalSave = document.getElementById('task-modal-save') as HTMLButtonElement;
  const modalCancel = document.getElementById('task-modal-cancel') as HTMLButtonElement;

  const modalRepoList = document.getElementById('task-modal-repos') as HTMLUListElement;
  const modalLinkList = document.getElementById('task-modal-links') as HTMLUListElement;
  const modalLinkInput = document.getElementById('task-modal-link-input') as HTMLInputElement;
  const modalWorktree = document.getElementById('task-modal-worktree') as HTMLInputElement;

  let modalRepos: string[] = [];
  let modalLinks: string[] = [];

  let modalMode: 'create' | 'edit' = 'create';
  let modalCreateStatus: TaskStatus = 'backlog';
  let modalEditTarget: Task | null = null;

  /** Final path segment, tolerating a trailing slash. Falls back to the path. */
  function directoryName(fullPath: string): string {
    return fullPath.split('/').filter(Boolean).pop() ?? fullPath;
  }

  function renderModalList(kind: 'repos' | 'links'): void {
    const list = kind === 'repos' ? modalRepoList : modalLinkList;
    const values = kind === 'repos' ? modalRepos : modalLinks;
    list.innerHTML = '';

    values.forEach((value, index) => {
      const li = document.createElement('li');

      const text = document.createElement('span');
      text.className = kind === 'links' ? 'entry-value clickable' : 'entry-value';
      // A repo row shows the directory name; the full path is the tooltip.
      text.textContent = kind === 'repos' ? directoryName(value) : value;
      text.title = value;
      if (kind === 'links') {
        text.addEventListener('click', () => { window.api.openUrl(value); });
      }

      const remove = document.createElement('button');
      remove.className = 'entry-remove';
      remove.type = 'button';
      remove.title = 'Remove';
      remove.textContent = '×';
      remove.addEventListener('click', (e: MouseEvent) => {
        e.stopPropagation();   // must not open the link
        values.splice(index, 1);
        renderModalList(kind);
      });

      li.append(text, remove);
      list.appendChild(li);
    });
  }

  function syncModalSaveEnabled(): void {
    modalSave.disabled = modalTitle.value.trim() === '';
  }

  function fillModalFields(task: Task | null): void {
    modalTitle.value = task?.title ?? '';
    modalDescription.value = task?.description ?? '';
    modalType.value = task?.type ?? '';
    modalTicket.value = task?.ticketKey ?? '';
    modalWorktree.checked = task?.useWorktree === true;
    // Absent means empty: a task saved before these fields existed has neither.
    modalRepos = [...(task?.repos ?? [])];
    modalLinks = [...(task?.links ?? [])];
    modalLinkInput.hidden = true;
    modalLinkInput.value = '';
    modalLinkInput.classList.remove('invalid');
    renderModalList('repos');
    renderModalList('links');
    syncModalSaveEnabled();
  }

  function openTaskModal(mode: 'create' | 'edit', context: TaskStatus | Task): void {
    modalMode = mode;
    modalEditTarget = null;
    if (mode === 'create') {
      modalCreateStatus = context as TaskStatus;
      modalHeading.textContent = 'New task';
      fillModalFields(null);
    } else {
      modalEditTarget = context as Task;
      modalHeading.textContent = 'Edit task';
      fillModalFields(modalEditTarget);
    }
    modal.hidden = false;
    modalTitle.focus();
  }

  function closeTaskModal(): void {
    modal.hidden = true;
    // Otherwise activeElement is <body> and keystrokes go nowhere until the
    // user clicks a pane — on the routine path of every create and edit.
    terminalWrapper.focus();
  }

  /** Writes the modal's values. Returns false when the title is blank. */
  /**
   * Commit a link typed but not yet entered. Returns false when the pending
   * text is present and unusable — saving would otherwise discard a URL that
   * is visible on screen at the moment Save is pressed.
   */
  function commitPendingLink(): boolean {
    if (modalLinkInput.hidden) return true;
    const value = modalLinkInput.value.trim();
    if (value === '') return true;
    if (!isOpenableUrl(value)) {
      modalLinkInput.classList.add('invalid');
      modalLinkInput.focus();
      return false;
    }
    modalLinks.push(value);
    modalLinkInput.value = '';
    modalLinkInput.classList.remove('invalid');
    renderModalList('links');
    return true;
  }

  function isOpenableUrl(value: string): boolean {
    return value.startsWith('https://') || value.startsWith('http://');
  }

  function saveTaskModal(): boolean {
    if (!commitPendingLink()) return false;
    const title = modalTitle.value.trim();
    if (title === '') return false;

    const description = modalDescription.value.trim();
    const type = modalType.value as TaskType | '';
    const ticketKey = modalTicket.value.trim();

    if (modalMode === 'create') {
      createTaskFromModal(title, modalCreateStatus, {
        ...(description !== '' ? { description } : {}),
        ...(type !== '' ? { type } : {}),
        ...(ticketKey !== '' ? { ticketKey } : {}),
        ...(modalRepos.length > 0 ? { repos: [...modalRepos] } : {}),
        ...(modalLinks.length > 0 ? { links: [...modalLinks] } : {}),
        ...(modalWorktree.checked ? { useWorktree: true } : {}),
      });
      if (modalCreateStatus === 'backlog') expandBacklog();
    } else {
      if (!modalEditTarget) return false;   // never silently report a save that wrote nothing
      updateTaskFromModal(modalEditTarget, title, {
        ...(description !== '' ? { description } : {}),
        ...(type !== '' ? { type } : {}),
        ...(ticketKey !== '' ? { ticketKey } : {}),
        ...(modalRepos.length > 0 ? { repos: [...modalRepos] } : {}),
        ...(modalLinks.length > 0 ? { links: [...modalLinks] } : {}),
        // Always sent, so clearing the box turns the flag off rather than leaving it set.
        useWorktree: modalWorktree.checked,
      });
    }

    renderSidebar();
    scheduleSave();
    return true;
  }

  document.getElementById('task-modal-add-repo')!.addEventListener('click', async () => {
    const dir = await window.api.pickDirectory();
    if (!dir) return;   // cancelled
    modalRepos.push(dir);
    renderModalList('repos');
  });

  document.getElementById('task-modal-add-link')!.addEventListener('click', () => {
    modalLinkInput.hidden = false;
    modalLinkInput.focus();
  });

  modalLinkInput.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();   // cancel the input, not the modal
      modalLinkInput.hidden = true;
      modalLinkInput.value = '';
      modalLinkInput.classList.remove('invalid');
      return;
    }
    if (e.key !== 'Enter' || e.metaKey) return;   // Cmd+Enter saves from any field
    e.preventDefault();
    e.stopPropagation();

    const value = modalLinkInput.value.trim();
    // open-url silently ignores anything else, so a stored ftp:// row would
    // look saved and do nothing. Refuse it here instead.
    if (!isOpenableUrl(value)) {
      modalLinkInput.classList.add('invalid');
      return;
    }
    modalLinks.push(value);
    modalLinkInput.value = '';
    modalLinkInput.classList.remove('invalid');
    renderModalList('links');
  });

  modalSave.addEventListener('click', () => {
    if (saveTaskModal()) closeTaskModal();
  });
  modalCancel.addEventListener('click', closeTaskModal);
  document.getElementById('task-modal-backdrop')!.addEventListener('click', closeTaskModal);

  modalTitle.addEventListener('input', syncModalSaveEnabled);

  // Enter is bound to the title field only: in the description it must insert a
  // newline, which a document-level submit handler would steal.
  modalTitle.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || e.metaKey) return;
    e.preventDefault();
    if (!saveTaskModal()) return;
    if (modalMode === 'edit') {
      closeTaskModal();
      return;
    }
    // Create mode stays open, cleared, for the next capture.
    fillModalFields(null);
    modalTitle.focus();
  });

  // Bound to document, not the modal: hiding the link input and re-rendering a
  // list both remove the focused element, dropping activeElement to <body>, and
  // a subtree listener would then never fire. Only Escape and Cmd+Enter match,
  // so a plain Enter in the description is still native.
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (modal.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeTaskModal();
    } else if (e.key === 'Enter' && e.metaKey) {
      e.preventDefault();
      if (saveTaskModal()) closeTaskModal();
    }
  });

  const STATUS_BUTTON: Record<TaskStatus, { glyph: string; title: string }> = {
    backlog: { glyph: '▶', title: 'Pick up' },
    doing: { glyph: '✓', title: 'Mark done' },
    done: { glyph: '↩', title: 'Reopen' },
  };

  /** A text button in a section header, in the slot Doing and Backlog use for `+`. */
  interface SectionAction { text: string; title: string; onClick: () => void }

  /**
   * Section header row. `createIn` is the status a `+` here would create; `action` takes that
   * slot instead, for a section where creating makes no sense — nobody creates a task as done.
   */
  // `hidden` > 0 reads as "6 of 11": the cap is visible rather than silently
  // swallowing completed tasks, which is what the 24h window used to do.
  function sectionHeader(
    label: string,
    count: number,
    createIn: TaskStatus | null,
    hidden = 0,
    action?: SectionAction,
  ): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'sidebar-section-header';
    const countText = count > 0 ? (hidden > 0 ? `${count} of ${count + hidden}` : String(count)) : '';
    li.innerHTML = `
      <span class="section-label">${label}</span>
      <span class="section-count">${countText}</span>
    `;
    if (createIn) {
      const add = document.createElement('button');
      add.className = 'section-add-btn';
      add.title = `New ${label.toLowerCase()} task`;
      add.textContent = '+';
      add.addEventListener('click', (e: MouseEvent) => {
        e.stopPropagation();
        openTaskModal('create', createIn);
      });
      li.appendChild(add);
    } else if (action) {
      const btn = document.createElement('button');
      btn.className = 'section-add-btn section-action-btn';
      btn.title = action.title;
      btn.textContent = action.text;
      btn.addEventListener('click', (e: MouseEvent) => {
        e.stopPropagation();
        action.onClick();
      });
      li.appendChild(btn);
    }
    return li;
  }

  function createTaskHeaderLi(task: Task): HTMLLIElement {
    const header = document.createElement('li');
    header.className = 'session-group-header';
    header.dataset.taskId = task.id;
    if (task.type) header.dataset.taskType = task.type;

    const btn = STATUS_BUTTON[task.status];
    // Offered on done tasks only: a task in progress gets a new session with +.
    const restorable = task.status === 'done' ? (task.claudeSessions?.length ?? 0) : 0;
    // The status button is LAST on purpose. The row is right-packed, so an
    // element's distance from the right edge depends only on what follows it:
    // with the hover-only buttons after it, revealing them shifted the status
    // button left just as the cursor arrived, and a fast click landed on the
    // wrong control. Nothing follows it now, so it never moves.
    header.innerHTML = `
      <span class="group-collapse-icon">${task.collapsed ? '▸' : '▾'}</span>
      <span class="group-name"></span>
      <span class="group-count">${task.sessionIds.length || ''}</span>
      <button class="task-session-btn" title="New session for this task">+</button>
      <button class="group-rename-btn" title="Rename task">✎</button>
      <button class="task-delete-btn" title="Delete task (its worktrees are removed, sessions are kept)">&times;</button>
      ${restorable ? `<button class="task-restore-btn" title="Reopen with its ${restorable} conversation${restorable === 1 ? '' : 's'}">⟲</button>` : ''}
      <button class="task-status-btn" title="${btn.title}">${btn.glyph}</button>
    `;

    // Same reason as the session name: titles are user-typed and persisted, so
    // one containing '<' would break every render from then on.
    (header.querySelector('.group-name') as HTMLSpanElement).textContent = task.title;

    (header.querySelector('.task-status-btn') as HTMLElement).addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      // State-based guard: a re-render replaces this button, so a DOM flag would not survive.
      if (taskOpsInFlight.has(task.id)) return;
      // The in-place case: unlinking a workspace cannot fail in a way worth a dialog, so this
      // advances the task and says what it did, with no confirmation and no branch touched.
      if (task.status === 'doing' && task.workspacePath && !task.worktrees?.length) {
        taskOpsInFlight.add(task.id);
        void (async () => {
          try {
            const leftovers = await releaseTaskWorkspace(task);
            if (task.status === 'doing') advanceTaskStatus(task);
            renderSidebar();
            scheduleSave();
            if (leftovers.length === 0) {
              showNotice('Workspace removed. Your branches and checkouts were not touched.', 'info', 6000);
            } else {
              showNotice(
                'Workspace links removed, but these were left in place because they are not links:\n' +
                leftovers.join('\n') + '\n\nYour branches and checkouts were not touched.',
                'warn', 0,
              );
            }
          } finally {
            taskOpsInFlight.delete(task.id);
          }
        })();
        return;
      }
      // Only the transition to done touches worktrees; every other advance is unchanged.
      if (task.status === 'doing' && task.worktrees?.length) {
        taskOpsInFlight.add(task.id);
        void (async () => {
          try {
            const attemptedCount = task.worktrees!.length;
            const failures = await removeTaskWorktreesFor(task);
            // A task switched from in-place to worktrees can still carry the older workspace.
            await releaseTaskWorkspace(task);
            // Re-check so a stale continuation can never advance a second time.
            if (task.status === 'doing') advanceTaskStatus(task);
            renderSidebar();
            scheduleSave();
            if (failures.length === 0) {
              showNotice(`Removed ${attemptedCount} worktree${attemptedCount === 1 ? '' : 's'}. The branch was kept.`, 'info', 6000);
            } else {
              const kept = failures.map(f => `${f.worktree.repo || '(unknown repo)'}: ${f.reason}`).join('\n\n');
              const head = failures.length === attemptedCount
                ? `No worktrees were removed. They stay listed on this task, and the branch was kept.`
                : `Removed ${attemptedCount - failures.length} of ${attemptedCount} worktrees. ${failures.length} could not be removed and ${failures.length === 1 ? 'stays' : 'stay'} listed on this task. The branch was kept.`;
              // The last sentence is load-bearing, not politeness: Done shows only the most
              // recent DONE_VISIBLE_LIMIT tasks, and once this one is pushed out the task holding
              // the surviving worktree is only reachable through the header's "all".
              const remedy = 'To retry: commit or stash the changes, then reopen the task with \u21A9 and mark it done again. ' +
                'Once six newer tasks are done this one moves out of view; "all" in the Done header brings it back.';
              showNotice(`${head}\n${kept}\n\n${remedy}`, 'warn', 0);
            }
          } finally {
            taskOpsInFlight.delete(task.id);
          }
        })();
        return;
      }
      advanceTaskStatus(task);
      renderSidebar();
      scheduleSave();
    });

    (header.querySelector('.group-rename-btn') as HTMLElement).addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      openTaskModal('edit', task);
    });

    (header.querySelector('.task-delete-btn') as HTMLElement).addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      // Same state-based guard as the status button: deleting mid-creation would write
      // task.worktrees onto an object no longer in appState and persist a state with no task.
      if (taskOpsInFlight.has(task.id)) return;
      const count = task.worktrees?.length ?? 0;
      if (count === 0) {
        if (!task.workspacePath) {
          removeTask(task.id);
          renderSidebar();
          scheduleSave();
          return;
        }
        // Only symlinks to remove, so this needs no confirmation — but it must still happen
        // before the task goes, or the workspace directory is orphaned with nothing naming it.
        taskOpsInFlight.add(task.id);
        void (async () => {
          try {
            await releaseTaskWorkspace(task);
            removeTask(task.id);
            renderSidebar();
            scheduleSave();
          } finally {
            taskOpsInFlight.delete(task.id);
          }
        })();
        return;
      }
      // Deleting the task deletes the only record of these worktrees, so they come out first —
      // otherwise the directories and their registrations in each repo's .git/worktrees/ are
      // orphaned with nothing left pointing at them.
      const plural = count === 1 ? '' : 's';
      if (!window.confirm(
        `Delete "${task.title}" and remove its ${count} worktree${plural}?\n\n` +
        'The branch is kept, and so are the sessions. Worktrees with uncommitted changes are ' +
        'not removed, and the task is kept if any of them survive.',
      )) return;
      taskOpsInFlight.add(task.id);
      void (async () => {
        try {
          const failures = await removeTaskWorktreesFor(task);
          if (failures.length === 0) {
            await releaseTaskWorkspace(task);
            removeTask(task.id);
            showNotice(`Deleted "${task.title}" and removed ${count} worktree${plural}. The branch was kept.`, 'info', 6000);
          } else {
            // The task stays: it is the only record of what survived.
            const kept = failures.map(f => `${f.worktree.repo || '(unknown repo)'}: ${f.reason}`).join('\n\n');
            showNotice(
              `"${task.title}" was NOT deleted: ${failures.length} of ${count} worktree${plural} could not be removed, ` +
              'and the task is the only record of them.\n' + kept +
              '\n\nCommit or stash the changes, then delete the task again.',
              'warn', 0,
            );
          }
          renderSidebar();
          scheduleSave();
        } finally {
          taskOpsInFlight.delete(task.id);
        }
      })();
    });

  /**
   * Both paths return the directory the session opens in, or null having already shown why.
   *
   * One repo opens directly in its checkout; several open in an assembled root. That rule is the
   * same for worktrees and in-place branches, so there is only one thing to remember.
   */
  function sessionRootFor(task: Task, roots: string[], assembled: string): string {
    return roots.length === 1 ? roots[0] : assembled;
  }

  /** The branch-name clash both paths share: two tasks that would want one branch. */
  function reportBranchClash(task: Task, branch: string): boolean {
    const clash = otherTaskWithSameBranch(task, branch);
    if (!clash) return false;
    showNotice(
      `"${task.title}" and "${clash.title}" both want the branch "${branch}". ` +
      'Nothing was changed and no session was started. Set a ticketKey on one of them, ' +
      'or change its title, so the two branch names differ.',
      'error', 0,
    );
    return true;
  }

  /** Lets the notice paint before git blocks the main process. */
  function yieldToPaint(): Promise<void> {
    return new Promise<void>(r => requestAnimationFrame(() => setTimeout(r, 0)));
  }

  /**
   * `branch` is the task's derived branch for a new session, or the branch a conversation
   * recorded when one is reopened — which is what puts the worktrees back at the same paths.
   */
  async function prepareWorktreeRoot(task: Task, branch: string): Promise<string | null> {
    if (reportBranchClash(task, branch)) return null;
    showNotice('Creating worktrees\u2026 this can take a few seconds', 'info', 0);
    await yieldToPaint();

    let result: WorktreeResult;
    try {
      result = await createTaskWorktreesFor(task, branch);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!result.ok) {
      // No session, and task.worktrees is untouched. Rollback removes what this attempt
      // created; a branch git created before failing survives, and is simply reused by the
      // next attempt — so there is nothing here for the user to delete by hand.
      showNotice(
        `Could not create worktrees. No session was started.\n${result.error}` +
        (result.error.includes('could not clean up:')
          ? '\nA worktree left behind is named above. It is not recorded on the task, so + will keep ' +
            'refusing that path: commit or stash its changes and run git worktree remove on it.'
          : ''),
        'error', 0,
      );
      return null;
    }
    if (result.worktrees.length === 0) {
      // Only reachable if the repo list emptied between the check above and the call.
      showNotice('This task has no repositories, so there was nowhere to create a worktree.', 'error', 0);
      return null;
    }

    const returned = result.worktrees;
    const kept = (task.worktrees ?? []).filter(w => !returned.some(r => r.repo === w.repo && r.branch === w.branch));
    task.worktrees = [...kept, ...returned];
    scheduleSave(); // true as soon as the IPC returned, whatever happens to the session

    if (result.warnings.length > 0) showNotice(result.warnings.join('\n'), 'warn', 0);
    else hideNotice();

    // The task root is the parent of a returned worktree, never rebuilt: directory names
    // are disambiguated when two repos share a basename.
    const assembled = returned[0].path.replace(/\/[^/]+\/?$/, '');
    return sessionRootFor(task, returned.map(w => w.path), assembled);
  }

  /**
   * The default path: branch the user's REAL checkouts, then assemble a workspace of symlinks
   * so one session sees every repo. Nothing here copies or rebuilds an environment — the link
   * target is the checkout the user already has configured.
   */
  async function prepareInPlaceRoot(task: Task, branch: string): Promise<string | null> {
    const repos = task.repos ?? [];

    // Detection is automatic, the action is not: switching this repo under a running session
    // would pull the ground out from under it, so say so and let the user decide.
    const held = TaskLogic.taskHoldingRepoInPlace(appState, task, runningSessionIds());
    if (held) {
      showNotice(
        `${directoryName(held.repo)} is in use by "${held.other.title}", which has a session running in it. ` +
        'Nothing was changed and no session was started. Finish that task, close its session, ' +
        'or tick "Separate worktree per repo" on this one.',
        'error', 0,
      );
      return null;
    }
    if (reportBranchClash(task, branch)) return null;

    showNotice('Switching branches\u2026 this can take a few seconds', 'info', 0);
    await yieldToPaint();

    let result: CheckoutResponse;
    try {
      result = await window.api.checkoutBranches(repos, branch);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!result.ok) {
      showNotice(
        'Could not switch every repository to this task\u2019s branch, so none were changed and ' +
        `no session was started.\n${result.error}`,
        'error', 0,
      );
      return null;
    }

    if (repos.length === 1) {
      if (result.warnings.length > 0) showNotice(result.warnings.join('\n'), 'warn', 0);
      else hideNotice();
      return repos[0];
    }

    let assembled: WorkspaceResponse;
    try {
      assembled = await window.api.assembleWorkspace(task.id, branch, repos);
    } catch (err) {
      assembled = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!assembled.ok) {
      // The branches are switched and stay switched: they are the user's own checkouts on their
      // own branch, which is a perfectly good state to be left in, not something to undo.
      showNotice(
        `The repositories are on "${branch}", but the workspace that puts them ` +
        `under one directory could not be assembled, so no session was started.\n${assembled.error}`,
        'error', 0,
      );
      return null;
    }

    task.workspacePath = assembled.path;
    scheduleSave();
    if (result.warnings.length > 0) showNotice(result.warnings.join('\n'), 'warn', 0);
    else hideNotice();
    return sessionRootFor(task, repos, assembled.path);
  }

  /**
   * Reopen a done task with the conversations it recorded, and move it back to Doing.
   *
   * Transcripts are checked first, so a task whose conversations are all gone does not have its
   * branches switched for nothing. Conversations the app prepared a branch for are resumed only
   * after the task's root is rebuilt on the RECORDED branch, and only if that root is the
   * directory they ran in: Claude finds a conversation by its directory, and a mismatch means the
   * task's repos changed since — resuming elsewhere would hand the session the wrong files.
   */
  async function restoreTaskConversations(task: Task): Promise<void> {
    const records = task.claudeSessions ?? [];
    let available: string[];
    try {
      available = await window.api.availableConversations(records.map(r => r.uuid));
    } catch {
      available = [];
    }

    const openByConversation = new Map<string, string>();
    for (const [id, s] of sessions) {
      if (s.status !== 'done' && s.claudeSessionId) openByConversation.set(s.claudeSessionId, id);
    }
    const plan = TaskLogic.planRestore(task, openByConversation, new Set(available));

    if (plan.prepared.length === 0 && plan.direct.length === 0) {
      if (plan.open.length > 0) {
        switchToSession(plan.open[0]);
        return;
      }
      showNotice(
        `Nothing to reopen: Claude no longer has the transcripts of "${task.title}"’s conversations. ` +
        'It deletes them after cleanupPeriodDays (30 by default).',
        'warn', 0,
      );
      return;
    }

    let root: string | null = null;
    if (plan.prepared.length > 0 && plan.branch) {
      root = task.useWorktree
        ? await prepareWorktreeRoot(task, plan.branch)
        : await prepareInPlaceRoot(task, plan.branch);
      if (root === null) return; // the preparer has already explained why
    }

    const opened: string[] = [];
    const moved: ClaudeSessionRecord[] = [];
    const failed: ClaudeSessionRecord[] = [];
    const resume = async (record: ClaudeSessionRecord): Promise<void> => {
      let session: SessionInfo | null = null;
      try {
        session = await window.api.createSessionAt(record.cwd, { resume: record.uuid });
      } catch { /* reported below */ }
      if (!session) {
        failed.push(record);
        return;
      }
      sessions.set(session.id, session);
      attachSessionToTask(session.id, task.id); // already recorded; the first record is kept
      opened.push(session.id);
    };
    for (const record of plan.prepared) {
      if (record.cwd === root) await resume(record);
      else moved.push(record);
    }
    for (const record of plan.direct) await resume(record);

    // A rebuilt root belongs to a task in progress, even if nothing could be resumed in it.
    if (opened.length > 0 || root !== null) TaskLogic.setTaskStatus(task, 'doing', Date.now());
    renderSidebar();
    scheduleSave();
    const focus = opened[opened.length - 1] ?? plan.open[0];
    if (focus) switchToSession(focus);

    const plural = (n: number) => (n === 1 ? ' was' : 's were');
    const problems: string[] = [];
    if (moved.length > 0) {
      problems.push(
        `${moved.length} conversation${plural(moved.length)} not reopened: they ran in ` +
        `${moved.map(r => r.cwd).join(', ')}, but this task now opens in ${root}, so its repositories changed since.`,
      );
    }
    if (plan.otherBranch.length > 0) {
      const branches = [...new Set(plan.otherBranch.map(r => r.branch))].join(', ');
      problems.push(
        `${plan.otherBranch.length} conversation${plural(plan.otherBranch.length)} left alone: they ran on ` +
        `${branches}, and a checkout holds one branch at a time.`,
      );
    }
    if (failed.length > 0) {
      problems.push(
        `${failed.length} conversation${plural(failed.length)} not reopened: ` +
        `${failed.map(r => r.cwd).join(', ')} no longer exists.`,
      );
    }
    if (plan.missing.length > 0) {
      problems.push(
        `${plan.missing.length} conversation${plural(plan.missing.length)} gone: Claude deletes transcripts ` +
        'after cleanupPeriodDays (30 by default).',
      );
    }
    if (problems.length > 0) showNotice(problems.join('\n'), 'warn', 0);
  }

    header.querySelector('.task-restore-btn')?.addEventListener('click', (e: Event) => {
      e.stopPropagation();
      if (taskOpsInFlight.has(task.id)) return;
      taskOpsInFlight.add(task.id);
      void restoreTaskConversations(task).finally(() => taskOpsInFlight.delete(task.id));
    });

    (header.querySelector('.task-session-btn') as HTMLElement).addEventListener('click', async (e: MouseEvent) => {
      e.stopPropagation();
      const guarded = !!task.repos?.length;
      if (guarded) {
        if (taskOpsInFlight.has(task.id)) return;
        taskOpsInFlight.add(task.id);
      }
      try {
        let session: SessionInfo | null;
        let branch: string | undefined; // set only when this flow prepares one
        if (!task.repos?.length) {
          hideNotice(); // a previous task's failure must not sit beside a session that just opened
          session = await window.api.createSession();
        } else {
          branch = TaskLogic.taskBranchName(task);
          const root = task.useWorktree
            ? await prepareWorktreeRoot(task, branch)
            : await prepareInPlaceRoot(task, branch);
          if (root === null) return; // the preparer has already explained why
          let spawnError = '';
          try {
            session = await window.api.createSessionAt(root);
          } catch (err) {
            session = null;
            spawnError = err instanceof Error ? err.message : String(err);
          }
          if (!session) {
            showNotice(
              `Everything is ready at ${root} but the session could not be started. Press + again to retry.` +
              (spawnError ? `\n${spawnError}` : ''),
              'error', 0,
            );
            return;
          }
        }
        if (!session) return;
        sessions.set(session.id, session);
        attachSessionToTask(session.id, task.id, branch);
        renderSidebar();
        scheduleSave();
        switchToSession(session.id);
      } finally {
        if (guarded) taskOpsInFlight.delete(task.id);
      }
    });

    header.addEventListener('click', (e: MouseEvent) => {
      const cls = (e.target as HTMLElement).classList;
      if (cls.contains('group-rename-btn') || cls.contains('task-status-btn')) return;
      if (cls.contains('task-delete-btn') || cls.contains('task-session-btn')) return;
      if (cls.contains('task-restore-btn')) return;
      if (cls.contains('session-rename-input')) return;
      task.collapsed = !task.collapsed;
      renderSidebar();
      scheduleSave();
    });

    // Dropping a session on a task attaches it. There are no above/below zones:
    // order is derived, so position is not something a drop can express.
    header.addEventListener('dragover', (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      clearDropIndicators();
      header.classList.add('drop-target-merge');
    });

    header.addEventListener('dragleave', () => {
      header.classList.remove('drop-target-merge');
    });

    header.addEventListener('drop', (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      clearDropIndicators();
      const draggedId = e.dataTransfer!.getData('text/plain');
      if (!draggedId || !sessions.has(draggedId)) return;
      attachSessionToTask(draggedId, task.id);
      renderSidebar();
      scheduleSave();
    });

    return header;
  }

  function appendSection(
    list: HTMLElement,
    label: string,
    tasks: Task[],
    createIn: TaskStatus | null,
    collapsed: boolean,
    hidden = 0,
    onToggle?: () => void,
    action?: SectionAction,
  ): void {
    const header = sectionHeader(label, tasks.length, createIn, hidden, action);
    // A section is collapsible exactly when it was given something to toggle.
    if (onToggle) {
      header.classList.add('collapsible');
      header.addEventListener('click', (e: MouseEvent) => {
        if ((e.target as HTMLElement).classList.contains('section-add-btn')) return;
        onToggle();
        renderSidebar();
      });
    }
    list.appendChild(header);
    if (collapsed) return;

    for (const task of tasks) {
      list.appendChild(createTaskHeaderLi(task));
      if (task.collapsed) continue;
      for (const sid of task.sessionIds) {
        const session = sessions.get(sid);
        if (session) list.appendChild(createSessionLi(sid, session, true));
      }
    }
  }

  // One transient message area. textContent only: errors embed user paths and git output.
  const noticeEl = document.getElementById('notice') as HTMLElement;
  let noticeTimer: number | undefined;
  function hideNotice(): void {
    window.clearTimeout(noticeTimer);
    noticeEl.hidden = true;
  }
  /** durationMs 0 keeps it until clicked or replaced. */
  function showNotice(text: string, kind: 'info' | 'warn' | 'error', durationMs: number): void {
    window.clearTimeout(noticeTimer);
    noticeEl.textContent = text;
    noticeEl.className = kind === 'info' ? '' : kind;
    noticeEl.hidden = false;
    if (durationMs > 0) noticeTimer = window.setTimeout(hideNotice, durationMs);
  }
  noticeEl.addEventListener('click', hideNotice);

  function renderSidebar(): void {
    if (dragInProgress || renameInProgress) return;

    const renameBtn = document.getElementById('rename-session-btn')!;
    renameBtn.style.display = activeSessionId ? 'inline-block' : 'none';

    const list = document.getElementById('session-list')!;
    list.innerHTML = '';

    const sections = sidebarSections();

    appendSection(list, 'Doing', sections.doing, 'doing', false);
    appendSection(list, 'Backlog', sections.backlog, 'backlog', backlogCollapsed, 0, toggleBacklogCollapsed);
    if (sections.done.length > 0) {
      // Offered only while something is hidden, or to undo a show-all that still has an effect.
      const total = sections.done.length + sections.doneHidden;
      const action: SectionAction | undefined = sections.doneHidden > 0
        ? { text: 'all', title: `Show all ${total} done tasks`, onClick: () => {
            toggleDoneShowAll();
            if (doneCollapsed) toggleDoneCollapsed(); // asking to see them all means expanded
            renderSidebar();
          } }
        : doneShowAll && total > TaskLogic.DONE_VISIBLE_LIMIT
          ? { text: 'recent', title: `Show only the ${TaskLogic.DONE_VISIBLE_LIMIT} most recent`, onClick: () => {
              toggleDoneShowAll();
              renderSidebar();
            } }
          : undefined;
      appendSection(list, 'Done', sections.done, null, doneCollapsed, sections.doneHidden, toggleDoneCollapsed, action);
    }

    if (sections.loose.length > 0) {
      list.appendChild(sectionHeader('Loose sessions', sections.loose.length, null));
      for (const id of sections.loose) {
        const session = sessions.get(id);
        if (session) list.appendChild(createSessionLi(id, session, false));
      }
    }

    // Drop onto empty list area detaches a session from its task. Looseness is
    // derived from "belongs to no task", so detaching is the whole operation.
    list.ondragover = (e: DragEvent) => {
      if (e.target === list) e.preventDefault();
    };

    list.ondrop = (e: DragEvent) => {
      if (e.target !== list) return;
      e.preventDefault();
      clearDropIndicators();
      const draggedId = e.dataTransfer!.getData('text/plain');
      if (!draggedId || !sessions.has(draggedId)) return;
      detachSession(draggedId);
      renderSidebar();
      scheduleSave();
    };
  }
});

/**
 * history.js — Annuler / Rétablir par commandes.
 * Chaque commande exécutée enregistre { label, before, after } (instantanés JSON du projet, sans médias :
 * quelques Ko), ce qui rend toute commande annulable, y compris celles des modules, sans code d'inversion.
 */
export class History {
  constructor(limit = 300) {
    this.limit = limit;
    this.undoStack = [];
    this.redoStack = [];
  }
  record(label, before, after) {
    if (before === after) return false;
    this.undoStack.push({ label, before, after });
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack.length = 0;
    return true;
  }
  /** Renvoie l'entrée annulée ({ label, before }) ou null. */
  undo() {
    const e = this.undoStack.pop();
    if (e) this.redoStack.push(e);
    return e || null;
  }
  redo() {
    const e = this.redoStack.pop();
    if (e) this.undoStack.push(e);
    return e || null;
  }
  clear() { this.undoStack.length = 0; this.redoStack.length = 0; }
  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  get undoLabel() { return this.undoStack.at(-1)?.label || ''; }
  get redoLabel() { return this.redoStack.at(-1)?.label || ''; }
}

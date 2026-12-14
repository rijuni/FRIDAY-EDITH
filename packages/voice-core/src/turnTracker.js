/**
 * Tracks monotonic voice turn IDs and chunk sequence numbers so interrupted or stale
 * server audio frames can never overlap with new user speech.
 */
export class VoiceTurnTracker {
  constructor() {
    this.activeTurnId = 0;
    this.highestValidTurnId = 0;
    this.lastSeqByTurn = new Map();
    this.interruptedTurns = new Set();
  }

  /**
   * Starts a new active turn and invalidates any earlier in-flight turn audio.
   * @param {number|null} explicitTurnId
   */
  beginTurn(explicitTurnId = null) {
    const nextId = typeof explicitTurnId === 'number' && explicitTurnId > this.highestValidTurnId
      ? explicitTurnId
      : this.highestValidTurnId + 1;
    this.activeTurnId = nextId;
    this.highestValidTurnId = nextId;
    this.lastSeqByTurn.set(nextId, 0);
    return nextId;
  }

  /**
   * Marks the current turn interrupted immediately on local barge-in.
   */
  interruptCurrentTurn() {
    if (this.activeTurnId > 0) {
      this.interruptedTurns.add(this.activeTurnId);
    }
    const interruptedId = this.activeTurnId;
    this.activeTurnId = 0;
    return interruptedId;
  }

  isCurrentTurn(turnId) {
    return typeof turnId === 'number' && turnId > 0 && turnId === this.activeTurnId && !this.interruptedTurns.has(turnId);
  }

  /**
   * Accepts an incoming TTS audio frame only if it belongs to the active non-interrupted turn
   * and advances sequence ordering strictly.
   */
  acceptAudioFrame(turnId, seq) {
    if (!this.isCurrentTurn(turnId)) return false;
    if (typeof seq !== 'number' || seq <= 0) return false;
    const prevSeq = this.lastSeqByTurn.get(turnId) || 0;
    if (seq <= prevSeq) return false;
    this.lastSeqByTurn.set(turnId, seq);
    return true;
  }

  reset() {
    this.activeTurnId = 0;
    this.highestValidTurnId = 0;
    this.lastSeqByTurn.clear();
    this.interruptedTurns.clear();
  }
}

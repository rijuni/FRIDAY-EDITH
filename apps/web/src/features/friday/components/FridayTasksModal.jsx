import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  ListChecks,
  Loader2,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Square,
  X
} from 'lucide-react';
import { useFridayStore } from '../../../stores/fridayStore';

const STATUS_BADGES = {
  PENDING: 'border-slate-500/40 bg-slate-500/15 text-slate-200',
  PLANNING: 'border-purple-400/40 bg-purple-500/20 text-purple-200',
  AWAITING_APPROVAL: 'border-amber-400/50 bg-amber-500/20 text-amber-200',
  RUNNING: 'border-cyan-400/50 bg-cyan-500/20 text-cyan-100',
  PAUSED: 'border-amber-300/40 bg-amber-500/10 text-amber-100',
  COMPLETED: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200',
  FAILED: 'border-red-400/40 bg-red-500/15 text-red-200',
  CANCELLED: 'border-slate-600/40 bg-slate-700/20 text-slate-400',
  SKIPPED: 'border-slate-600/40 bg-slate-700/15 text-slate-400'
};

const RISK_BADGES = {
  READ_ONLY: { label: 'Read-Only', cls: 'bg-emerald-500/15 text-emerald-200 border-emerald-400/30', Icon: ShieldCheck },
  WRITE_REVERSIBLE: { label: 'Reversible Write', cls: 'bg-amber-500/15 text-amber-200 border-amber-400/30', Icon: ShieldAlert },
  SENSITIVE: { label: 'Sensitive Approval', cls: 'bg-rose-500/15 text-rose-200 border-rose-400/35', Icon: ShieldAlert }
};

export function FridayTasksModal({ isOpen, onClose, initialObjective = '' }) {
  const tasks = useFridayStore((s) => s.tasks);
  const activeTask = useFridayStore((s) => s.activeTask);
  const isLoadingTasks = useFridayStore((s) => s.isLoadingTasks);
  const isPlanningTask = useFridayStore((s) => s.isPlanningTask);
  const isExecutingTask = useFridayStore((s) => s.isExecutingTask);
  const taskError = useFridayStore((s) => s.taskError);
  const fetchTasks = useFridayStore((s) => s.fetchTasks);
  const selectTask = useFridayStore((s) => s.selectTask);
  const createTask = useFridayStore((s) => s.createTask);
  const clarifyTask = useFridayStore((s) => s.clarifyTask);
  const executeTask = useFridayStore((s) => s.executeTask);
  const pauseTask = useFridayStore((s) => s.pauseTask);
  const cancelTask = useFridayStore((s) => s.cancelTask);
  const approveTaskStep = useFridayStore((s) => s.approveTaskStep);
  const rejectTaskStep = useFridayStore((s) => s.rejectTaskStep);
  const retryTaskStep = useFridayStore((s) => s.retryTaskStep);
  const modifyTaskStep = useFridayStore((s) => s.modifyTaskStep);

  const [objective, setObjective] = useState(initialObjective || '');
  const [clarificationAnswers, setClarificationAnswers] = useState({});
  const [editingStepId, setEditingStepId] = useState(null);
  const [stepParamsDraft, setStepParamsDraft] = useState('');
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setLocalError('');
    setEditingStepId(null);
    if (initialObjective) setObjective(initialObjective);
    fetchTasks();
  }, [isOpen, initialObjective, fetchTasks]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handlePlan = async (autoExecute) => {
    if (!objective.trim()) return;
    setLocalError('');
    await createTask({ objective: objective.trim(), autoExecute });
  };

  const handleClarifySubmit = async (e) => {
    e.preventDefault();
    if (!activeTask) return;
    setLocalError('');
    await clarifyTask(activeTask.id, clarificationAnswers, true);
    setClarificationAnswers({});
  };

  const beginEditStep = (step) => {
    setEditingStepId(step.id);
    setStepParamsDraft(JSON.stringify(step.input || {}, null, 2));
    setLocalError('');
  };

  const saveEditedStep = async (step) => {
    try {
      const parsed = JSON.parse(stepParamsDraft || '{}');
      setLocalError('');
      await modifyTaskStep(activeTask.id, step.id, parsed);
      setEditingStepId(null);
    } catch {
      setLocalError('Step parameters must be valid JSON.');
    }
  };

  const pendingQuestions = activeTask?.clarifications?.questions || [];
  const showClarifications = Boolean(activeTask && activeTask.status === 'PAUSED' && pendingQuestions.length > 0 && (!activeTask.steps || activeTask.steps.length === 0));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-md" onClick={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="friday-tasks-title"
        className="frosted-glass-card flex max-h-[90vh] w-full max-w-4xl flex-col rounded-2xl border border-indigo-300/25 p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="mb-4 flex items-center justify-between border-b border-white/10 pb-3">
          <div className="flex items-center gap-3">
            <span className="rounded-xl bg-indigo-500/20 p-2 text-indigo-200"><ListChecks className="h-5 w-5" /></span>
            <div>
              <h2 id="friday-tasks-title" className="font-semibold text-white">Autonomous Tasks &amp; Workflows</h2>
              <p className="text-xs text-slate-400">Plan multi-step tool workflows, inspect risk approvals, and monitor execution.</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close autonomous tasks" className="rounded-lg p-2 text-slate-400 hover:bg-white/10 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="mb-4 flex flex-col gap-2 rounded-xl border border-white/10 bg-black/20 p-3 sm:flex-row">
          <input
            type="text"
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
            placeholder="Describe a goal (e.g., Search uploaded policy docs and format an executive briefing)"
            aria-label="Task objective"
            className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/25 px-3 py-2 text-xs text-white placeholder:text-slate-500"
          />
          <div className="flex gap-2">
            <button
              type="button"
              disabled={!objective.trim() || isPlanningTask || isExecutingTask}
              onClick={() => handlePlan(false)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-400/35 bg-indigo-500/15 px-3 py-2 text-xs font-medium text-indigo-100 hover:bg-indigo-500/25 disabled:opacity-40"
            >
              {isPlanningTask ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ListChecks className="h-3.5 w-3.5" />}
              Preview Plan
            </button>
            <button
              type="button"
              disabled={!objective.trim() || isPlanningTask || isExecutingTask}
              onClick={() => handlePlan(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-purple-600 to-indigo-600 px-3 py-2 text-xs font-medium text-white disabled:opacity-40"
            >
              {isExecutingTask ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              Plan &amp; Run
            </button>
          </div>
        </div>

        {(localError || taskError) && (
          <div role="alert" className="mb-3 flex items-center gap-2 rounded-xl border border-red-400/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{localError || taskError}</span>
          </div>
        )}

        <div className="grid min-h-0 flex-1 gap-4 md:grid-cols-[minmax(12rem,0.7fr)_minmax(0,1.6fr)]">
          {/* Task Execution History Sidebar */}
          <div className="flex min-h-0 flex-col rounded-xl border border-white/10 bg-black/15 p-2.5">
            <div className="mb-2 flex items-center justify-between px-1">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Task History</span>
              {isLoadingTasks && <Loader2 className="h-3 w-3 animate-spin text-indigo-300" />}
            </div>
            <div className="min-h-24 flex-1 space-y-1.5 overflow-y-auto pr-1">
              {tasks.length === 0 ? (
                <p className="py-6 text-center text-xs text-slate-500">No tasks planned yet.</p>
              ) : (
                tasks.map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    onClick={() => selectTask(task.id)}
                    className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors ${
                      activeTask?.id === task.id ? 'border-indigo-400/40 bg-indigo-500/15' : 'border-white/5 hover:bg-white/5'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${STATUS_BADGES[task.status] || STATUS_BADGES.PENDING}`}>
                        {task.status}
                      </span>
                      <span className="text-[9px] text-slate-500">{task.stepCount || task.steps?.length || 0} steps</span>
                    </div>
                    <p className="mt-1 truncate text-xs font-medium text-slate-100">{task.goalSummary || task.objective}</p>
                  </button>
                ))
              )}
            </div>
          </div>

          {/* Active Task Workspace */}
          <div className="flex min-h-0 flex-col overflow-y-auto rounded-xl border border-white/10 bg-black/15 p-3.5">
            {!activeTask ? (
              <div className="flex flex-1 flex-col items-center justify-center py-10 text-center text-xs text-slate-400">
                <Clock className="mb-2 h-6 w-6 text-slate-500" />
                Select a task from history or describe a new objective above.
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2 border-b border-white/10 pb-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${STATUS_BADGES[activeTask.status] || STATUS_BADGES.PENDING}`}>
                        {activeTask.status}
                      </span>
                      <span className="text-[10px] text-slate-500">Task {activeTask.id.slice(-8)}</span>
                    </div>
                    <h3 className="mt-1 text-sm font-semibold text-white">{activeTask.goalSummary || activeTask.objective}</h3>
                  </div>

                  {/* Lifecycle Action Controls */}
                  <div className="flex flex-wrap gap-1.5">
                    {['PENDING', 'PAUSED', 'FAILED'].includes(activeTask.status) && !showClarifications && (
                      <button
                        type="button"
                        disabled={isExecutingTask}
                        onClick={() => executeTask(activeTask.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/80 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-emerald-600 disabled:opacity-40"
                      >
                        <Play className="h-3 w-3" />
                        {activeTask.status === 'PAUSED' ? 'Resume' : 'Run Plan'}
                      </button>
                    )}
                    {['RUNNING', 'AWAITING_APPROVAL'].includes(activeTask.status) && (
                      <button
                        type="button"
                        onClick={() => pauseTask(activeTask.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-amber-400/35 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200 hover:bg-amber-500/20"
                      >
                        <Pause className="h-3 w-3" />Pause
                      </button>
                    )}
                    {!['COMPLETED', 'CANCELLED'].includes(activeTask.status) && (
                      <button
                        type="button"
                        onClick={() => cancelTask(activeTask.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-red-400/30 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-200 hover:bg-red-500/20"
                      >
                        <Square className="h-3 w-3" />Cancel
                      </button>
                    )}
                  </div>
                </div>

                {activeTask.errorMessage && (
                  <p className="rounded-lg border border-red-400/25 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                    {activeTask.errorMessage}
                  </p>
                )}

                {showClarifications && (
                  <form onSubmit={handleClarifySubmit} className="space-y-2 rounded-xl border border-amber-400/30 bg-amber-500/10 p-3">
                    <h4 className="text-xs font-semibold text-amber-200">Clarification Needed Before Execution</h4>
                    {pendingQuestions.map((question, qIdx) => (
                      <div key={qIdx}>
                        <label className="mb-1 block text-xs text-slate-200">{question}</label>
                        <input
                          type="text"
                          required
                          value={clarificationAnswers[`q${qIdx + 1}`] || ''}
                          onChange={(e) => setClarificationAnswers((c) => ({ ...c, [`q${qIdx + 1}`]: e.target.value }))}
                          className="w-full rounded-lg border border-white/15 bg-black/30 px-2.5 py-1.5 text-xs text-white"
                        />
                      </div>
                    ))}
                    <button type="submit" disabled={isPlanningTask} className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white">
                      Submit &amp; Run
                    </button>
                  </form>
                )}

                {/* Steps Progress Tracker */}
                <div className="space-y-2">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Execution Steps</h4>
                  {(activeTask.steps || []).map((step, sIdx) => {
                    const riskMeta = RISK_BADGES[step.riskTier] || RISK_BADGES.READ_ONLY;
                    const RiskIcon = riskMeta.Icon;
                    const isAwaiting = step.status === 'AWAITING_APPROVAL';
                    const canEdit = ['PENDING', 'PAUSED', 'AWAITING_APPROVAL', 'FAILED'].includes(step.status) && !['COMPLETED', 'CANCELLED'].includes(activeTask.status);

                    return (
                      <article
                        key={step.id}
                        className={`rounded-xl border p-3 ${isAwaiting ? 'border-amber-400/45 bg-amber-500/5' : 'border-white/10 bg-black/20'}`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-[10px] font-mono text-slate-500">#{sIdx + 1}</span>
                              <span className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${STATUS_BADGES[step.status] || STATUS_BADGES.PENDING}`}>
                                {step.status}
                              </span>
                              <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[9px] ${riskMeta.cls}`}>
                                <RiskIcon className="h-2.5 w-2.5" />{riskMeta.label}
                              </span>
                              {step.toolId && (
                                <span className="rounded bg-white/10 px-1.5 py-0.5 text-[9px] font-mono text-cyan-200">{step.toolId}</span>
                              )}
                            </div>
                            <p className="mt-1 text-xs font-medium text-white">{step.title}</p>
                            {step.description && <p className="mt-0.5 text-[11px] text-slate-400">{step.description}</p>}
                          </div>

                          <div className="flex items-center gap-1">
                            {canEdit && editingStepId !== step.id && (
                              <button
                                type="button"
                                onClick={() => beginEditStep(step)}
                                aria-label={`Edit parameters for ${step.title}`}
                                className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                            )}
                            {step.status === 'FAILED' && (
                              <button
                                type="button"
                                onClick={() => retryTaskStep(activeTask.id, step.id)}
                                className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/30 bg-cyan-500/15 px-2 py-1 text-[10px] text-cyan-100 hover:bg-cyan-500/25"
                              >
                                <RotateCcw className="h-3 w-3" />Retry
                              </button>
                            )}
                          </div>
                        </div>

                        {editingStepId === step.id ? (
                          <div className="mt-2 space-y-2">
                            <textarea
                              value={stepParamsDraft}
                              onChange={(e) => setStepParamsDraft(e.target.value)}
                              rows={4}
                              className="w-full rounded-lg border border-white/15 bg-black/35 p-2 font-mono text-[11px] text-slate-100"
                            />
                            <div className="flex gap-2">
                              <button type="button" onClick={() => saveEditedStep(step)} className="rounded bg-purple-600 px-2.5 py-1 text-[11px] text-white">Save Params</button>
                              <button type="button" onClick={() => setEditingStepId(null)} className="rounded border border-white/15 px-2.5 py-1 text-[11px] text-slate-300">Cancel</button>
                            </div>
                          </div>
                        ) : (
                          step.input && Object.keys(step.input).length > 0 && (
                            <pre className="mt-1.5 overflow-x-auto rounded bg-black/30 px-2 py-1 text-[10px] text-slate-300">
                              {JSON.stringify(step.input)}
                            </pre>
                          )
                        )}

                        {isAwaiting && (
                          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-400/35 bg-amber-500/15 px-2.5 py-2">
                            <span className="text-[11px] text-amber-100">Approval required before executing this action.</span>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                disabled={isExecutingTask}
                                onClick={() => approveTaskStep(activeTask.id, step.id)}
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                              >
                                <Check className="h-3 w-3" />Approve &amp; Execute
                              </button>
                              <button
                                type="button"
                                onClick={() => rejectTaskStep(activeTask.id, step.id)}
                                className="inline-flex items-center gap-1 rounded-lg border border-red-400/40 bg-red-500/20 px-2.5 py-1 text-[11px] text-red-100 hover:bg-red-500/30"
                              >
                                <X className="h-3 w-3" />Deny
                              </button>
                            </div>
                          </div>
                        )}

                        {step.errorMessage && (
                          <p className="mt-1.5 text-[11px] text-red-300">Error: {step.errorMessage}</p>
                        )}

                        {step.output && (
                          <details className="mt-1.5 text-[10px] text-slate-400">
                            <summary className="cursor-pointer text-cyan-200/80 hover:text-cyan-100">Step output captured</summary>
                            <pre className="mt-1 max-h-32 overflow-auto rounded bg-black/35 p-2 text-[10px] text-slate-300">
                              {JSON.stringify(step.output?.data ?? step.output, null, 2)}
                            </pre>
                          </details>
                        )}
                      </article>
                    );
                  })}
                </div>

                {activeTask.resultSummary && (
                  <div className="rounded-xl border border-emerald-400/30 bg-emerald-500/10 p-3">
                    <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-emerald-200">
                      <CheckCircle2 className="h-4 w-4" />
                      Final Task Result
                    </div>
                    <div className="whitespace-pre-wrap text-xs text-slate-100">{activeTask.resultSummary}</div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

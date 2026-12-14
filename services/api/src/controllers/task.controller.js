import {
  cancelTask,
  clarifyAndReplanTask,
  createAndPlanTask,
  executeTask,
  getUserTask,
  listUserTasks,
  modifyTaskStepInput,
  pauseTask,
  resolveTaskStepApproval,
  retryFailedTaskStep
} from '../modules/agent/agent.orchestrator.js';

export async function listTasks(req, res, next) {
  try {
    const tasks = await listUserTasks({
      userId: req.user.id,
      status: req.query?.status || null,
      limit: req.query?.limit || 25
    });
    res.status(200).json({ status: 'success', data: { tasks } });
  } catch (err) {
    next(err);
  }
}

export async function createTask(req, res, next) {
  try {
    const task = await createAndPlanTask({
      user: req.user,
      objective: req.body.objective,
      conversationId: req.body.conversationId || null,
      model: req.body.model || null,
      maxSteps: req.body.maxSteps || 12,
      maxDurationMs: req.body.maxDurationMs || 300000,
      autoExecute: Boolean(req.body.autoExecute),
      clarifications: req.body.clarifications || null,
      requestId: req.id || '',
      ip: req.ip
    });
    res.status(201).json({ status: 'success', data: { task } });
  } catch (err) {
    if (err?.statusCode && !res.headersSent) {
      return res.status(err.statusCode).json({
        status: 'error',
        statusCode: err.statusCode,
        errorCode: err.errorCode,
        message: err.message
      });
    }
    next(err);
  }
}

export async function getTask(req, res, next) {
  try {
    const task = await getUserTask({ userId: req.user.id, taskId: req.params.id });
    if (!task) {
      return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Task not found' });
    }
    res.status(200).json({ status: 'success', data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function clarifyTask(req, res, next) {
  try {
    const task = await clarifyAndReplanTask({
      user: req.user,
      taskId: req.params.id,
      answers: req.body.answers,
      model: req.body.model || null,
      autoExecute: Boolean(req.body.autoExecute),
      requestId: req.id || '',
      ip: req.ip
    });
    res.status(200).json({ status: 'success', data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function runOrResumeTask(req, res, next) {
  try {
    const task = await executeTask({
      user: req.user,
      taskId: req.params.id,
      model: req.body?.model || null,
      requestId: req.id || '',
      ip: req.ip
    });
    res.status(200).json({ status: 'success', data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function pauseTaskHandler(req, res, next) {
  try {
    const task = await pauseTask({ user: req.user, taskId: req.params.id, ip: req.ip });
    res.status(200).json({ status: 'success', data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function cancelTaskHandler(req, res, next) {
  try {
    const task = await cancelTask({ user: req.user, taskId: req.params.id, ip: req.ip });
    res.status(200).json({ status: 'success', data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function approveStepHandler(req, res, next) {
  try {
    const task = await resolveTaskStepApproval({
      user: req.user,
      taskId: req.params.id,
      stepId: req.params.stepId,
      decision: 'APPROVED',
      reason: req.body?.reason || null,
      autoResume: req.body?.autoResume !== false,
      requestId: req.id || '',
      ip: req.ip
    });
    res.status(200).json({ status: 'success', data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function rejectStepHandler(req, res, next) {
  try {
    const task = await resolveTaskStepApproval({
      user: req.user,
      taskId: req.params.id,
      stepId: req.params.stepId,
      decision: 'DENIED',
      reason: req.body?.reason || null,
      autoResume: false,
      requestId: req.id || '',
      ip: req.ip
    });
    res.status(200).json({ status: 'success', data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function retryStepHandler(req, res, next) {
  try {
    const task = await retryFailedTaskStep({
      user: req.user,
      taskId: req.params.id,
      stepId: req.params.stepId,
      requestId: req.id || '',
      ip: req.ip
    });
    res.status(200).json({ status: 'success', data: { task } });
  } catch (err) {
    next(err);
  }
}

export async function modifyStepHandler(req, res, next) {
  try {
    const task = await modifyTaskStepInput({
      user: req.user,
      taskId: req.params.id,
      stepId: req.params.stepId,
      params: req.body.params,
      ip: req.ip
    });
    res.status(200).json({ status: 'success', data: { task } });
  } catch (err) {
    next(err);
  }
}

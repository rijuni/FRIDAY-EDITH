import { providerKeyService } from '../modules/secrets/providerKey.service.js';

export async function listKeys(req, res, next) {
  try {
    const keys = await providerKeyService.listUserKeys({ userId: req.user.id });
    res.status(200).json({
      status: 'success',
      data: { keys }
    });
  } catch (error) {
    next(error);
  }
}

export async function setKey(req, res, next) {
  try {
    const { provider, apiKey, isDefault } = req.body;
    const key = await providerKeyService.setProviderKey({
      userId: req.user.id,
      provider,
      apiKey,
      isDefault,
      ip: req.ip
    });

    res.status(201).json({
      status: 'success',
      data: { key }
    });
  } catch (error) {
    next(error);
  }
}

export async function deleteKey(req, res, next) {
  try {
    const { provider } = req.params;
    await providerKeyService.deleteProviderKey({
      userId: req.user.id,
      provider,
      ip: req.ip
    });

    res.status(200).json({
      status: 'success',
      message: `Provider key for '${provider}' deleted successfully`
    });
  } catch (error) {
    next(error);
  }
}

export async function setDefault(req, res, next) {
  try {
    const { provider } = req.params;
    const key = await providerKeyService.setDefaultProvider({
      userId: req.user.id,
      provider,
      ip: req.ip
    });

    res.status(200).json({
      status: 'success',
      data: { key }
    });
  } catch (error) {
    next(error);
  }
}

export async function validateKey(req, res, next) {
  try {
    const { provider, apiKey } = req.body;
    const result = await providerKeyService.validateProviderCredential({
      userId: req.user.id,
      provider,
      apiKey: apiKey || null,
      ip: req.ip
    });

    const statusCode = result.valid ? 200 : result.errorCode === 'PROVIDER_AUTH_FAILED' ? 401 : 400;
    res.status(statusCode).json({
      status: result.valid ? 'success' : 'fail',
      data: result
    });
  } catch (error) {
    next(error);
  }
}

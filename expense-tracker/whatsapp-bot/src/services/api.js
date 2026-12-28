import axios from 'axios';
import { notifyError } from './discord.js';

const API_URL = process.env.API_URL || 'http://api:3000';

const api = axios.create({
  baseURL: API_URL,
  timeout: 60000, // 60s for Claude API calls
  headers: { 'X-Api-Key': process.env.API_AUTH_SECRET || '' },
});

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error.response?.status;

    // Extract the server's real error (e.g. the upstream Claude failure) instead
    // of axios's generic "Request failed with status code 500", and attach it so
    // handlers can surface it in the WhatsApp reply.
    const errorMessage = error.response?.data?.error
      || error.response?.data?.message
      || error.code
      || error.message
      || 'unknown error';
    error.apiMessage = errorMessage;

    // Only alert Discord for server-side (5xx) and network failures — 4xx are
    // user errors already surfaced in the reply, not worth paging for.
    const isClientError = typeof status === 'number' && status >= 400 && status < 500;
    if (!isClientError) {
      const meta = error.config?.meta || {};
      // Fire-and-forget: never await, never let webhook failure affect the caller
      notifyError({
        endpoint: error.config?.url || null,
        method: error.config?.method?.toUpperCase() || null,
        status: typeof status === 'number' ? status : null,
        errorMessage,
        sender: meta.sender,
        messagePreview: meta.messagePreview
      });
    }

    return Promise.reject(error);
  }
);

export async function parseText(text, meta = {}) {
  const response = await api.post('/api/parse/text', { text }, { meta });
  return response.data;
}

export async function parseImage(base64Image, meta = {}) {
  // Longer than the API's own worst case: 30 s for the API key, then 130 s for the subscription.
  const response = await api.post('/api/parse/image', { image: base64Image }, { meta, timeout: 180000 });
  return response.data;
}

export async function createExpense(expense, meta = {}) {
  const response = await api.post('/api/expenses', expense, { meta });
  return response.data;
}

export async function getCategories(meta = {}) {
  const response = await api.get('/api/categories', { meta });
  return response.data;
}

export async function getExpenses(params = {}, meta = {}) {
  const response = await api.get('/api/expenses', { params, meta });
  return response.data;
}

export async function getStats(params = {}, meta = {}) {
  const response = await api.get('/api/stats/summary', { params, meta });
  return response.data;
}

export async function uploadImage(base64Image, filename, meta = {}) {
  const response = await api.post('/api/upload', { image: base64Image, filename }, { meta });
  return response.data;
}

export async function createCalorieEntry(entry, meta = {}) {
  const response = await api.post('/api/calories', entry, { meta });
  return response.data;
}

export async function getCalorieSummary(params = {}, meta = {}) {
  const response = await api.get('/api/calories/summary', { params, meta });
  return response.data;
}

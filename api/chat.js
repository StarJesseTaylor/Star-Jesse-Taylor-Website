// Star AI is closed. No prompts, models, external calls or message storage.
export default function handler(_request, response) {
  response.setHeader('Cache-Control', 'no-store');
  return response.status(404).end();
}

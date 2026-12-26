// Tells Vibe every minute that the services set up with it are linked. Vibe forgets a service after five minutes.
const services = { worker: 'VIBE_WORKER_TOKEN', core: 'VIBE_CORE_TOKEN', bots: 'VIBE_BOTS_TOKEN' }

async function send(env, service, token) {
  // The binding reaches Vibe directly. A public request between two Workers in the same zone can fail.
  const request = env.VIBE ? env.VIBE.fetch.bind(env.VIBE) : fetch
  const response = await request(env.VIBE_URL + '/api/setup/heartbeat', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ service }),
  })
  if (!response.ok) throw Error(`Vibe answered ${response.status} for ${service}`)
}

export default {
  async scheduled(event, env) {
    const results = await Promise.allSettled(Object.entries(services)
      .filter(([, name]) => env[name])
      .map(([service, name]) => send(env, service, env[name])))
    const failed = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason.message)
    // A failed run is visible in the Cloudflare dashboard. The next minute tries again.
    if (failed.length) throw Error(failed.join('; '))
  },
}

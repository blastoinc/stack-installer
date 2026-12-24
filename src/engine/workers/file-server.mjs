// Stores objects for the node backend. A front Worker sends each request to one of the file-server nodes.
const keyOf = url => {
  const key = new URL(url).pathname.replace(/^\/objects\//, '')
  if (!/^[A-Za-z0-9._-]+$/.test(key)) throw Error('key')
  return key
}

async function serve(request, env) {
  if (request.headers.get('Authorization') !== 'Bearer ' + env.FILE_SERVER_TOKEN) return new Response(null, { status: 401 })
  const url = new URL(request.url)
  if (url.pathname === '/health') return new Response('ok')
  let key
  try { key = keyOf(request.url) } catch { return new Response(null, { status: 400 }) }
  if (request.method === 'PUT') {
    await env.R2_BUCKET.put(key, await request.arrayBuffer())
    return new Response(null, { status: 201 })
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    const object = await env.R2_BUCKET.get(key)
    if (!object) return new Response(null, { status: 404 })
    return request.method === 'HEAD' ? new Response(null) : new Response(object.body)
  }
  if (request.method === 'DELETE') {
    await env.R2_BUCKET.delete(key)
    return new Response(null, { status: 204 })
  }
  return new Response(null, { status: 405 })
}

export default {
  async fetch(request, env) {
    const nodes = [env.FILE_SERVER_1, env.FILE_SERVER_2, env.FILE_SERVER_3, env.FILE_SERVER_4,
      env.FILE_SERVER_5, env.FILE_SERVER_6, env.FILE_SERVER_7, env.FILE_SERVER_8].filter(Boolean)
    if (nodes.length) return nodes[Math.floor(Math.random() * nodes.length)].fetch(request)
    return serve(request, env)
  },
}

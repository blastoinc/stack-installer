// Walks through the app in demo mode and saves one picture per screen.
const fs = require('node:fs')
const path = require('node:path')
const { _electron: electron } = require('playwright-core')

const out = path.resolve('screenshots')
const root = path.join(__dirname, '..')

async function open() {
  const app = await electron.launch({ executablePath: require('electron'), args: [root, '--demo', '--no-sandbox', '--lang=en-US'] })
  const page = await app.firstWindow()
  await page.waitForSelector('h1')
  return {
    app, page,
    title: text => page.locator('h1', { hasText: text }).waitFor({ timeout: 60000 }),
    press: name => page.getByRole('button', { name, exact: true }).click(),
    save: async name => page.screenshot({ path: path.join(out, `${name}.png`), fullPage: true }),
  }
}

async function cloudflare() {
  const { app, page, title, press, save } = await open()
  await save('01-welcome')
  await press('Sign in and start')
  await page.getByText('DEMO-1234').waitFor()
  await save('02-blasto-sign-in')
  await title('Where should Blasto run?')
  await save('03-place')
  await press('Continue')
  await title('Which domain')
  await save('04-cloudflare-domain')
  await press('Continue')
  await title('Where should Blasto keep its data?')
  await save('05-cloudflare-database')
  await press('Continue')
  await title('Ready to install')
  await save('06-review')
  await press('Install')
  await title('Create the MySQL database?')
  await save('07-database-price')
  await press('Yes, continue')
  await page.locator('li.active', { hasText: 'Blasto Bots' }).waitFor({ timeout: 60000 })
  await save('08-progress')
  await title('Blasto is ready')
  await save('09-finished')
  await app.close()
}

async function onPremise() {
  const { app, page, title, press, save } = await open()
  await page.locator('#language').selectOption('es')
  await page.locator('#theme').click()
  await press('Iniciar sesión y empezar')
  await title('¿Dónde debe funcionar Blasto?')
  await page.getByText('Esta computadora o servidor').click()
  await press('Continuar')
  await title('¿Quién usará Blasto?')
  await page.getByText('Mi equipo, en mi propio dominio').click()
  await page.locator('#domain').fill('example.com')
  await save('10-on-premise-domain-es-dark')
  await press('Continuar')
  await title('¿Dónde debe guardar Blasto sus datos?')
  await save('11-on-premise-database-es-dark')
  await press('Continuar')
  await title('Todo listo para instalar')
  await press('Instalar')
  await title('Blasto está listo')
  await save('12-on-premise-finished-es-dark')
  await app.close()
}

fs.mkdirSync(out, { recursive: true })
cloudflare().then(onPremise).catch(error => {
  console.error(error)
  process.exit(1)
})

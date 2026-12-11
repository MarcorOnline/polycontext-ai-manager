import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { setLang } from '@shared/i18n'
import './styles.css'

// La lingua si imposta prima di caricare la UI: i moduli possono usare `tr` già al caricamento.
// Cambiarla da Impostazioni ricarica la pagina.
void window.api.getAppInfo().then(async (info) => {
  setLang(info.lang)
  document.documentElement.lang = info.lang
  const { App } = await import('./App')
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>
  )
})

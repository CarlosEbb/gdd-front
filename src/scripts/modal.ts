let modalSystemInitialized = false
let backdropPointerDownDialog: HTMLDialogElement | null = null

function isClickOutsideDialog(dialog: HTMLDialogElement, clientX: number, clientY: number): boolean {
  const rect = dialog.getBoundingClientRect()
  return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom
}

function initModalSystem() {
  if (modalSystemInitialized) return
  modalSystemInitialized = true

  // Registrar si el clic comenzó sobre el backdrop para evitar cierres al arrastrar texto hacia afuera
  document.addEventListener('pointerdown', (event) => {
    const target = event.target

    if (target instanceof HTMLDialogElement && target.classList.contains('modal-dialog') && isClickOutsideDialog(target, event.clientX, event.clientY)) {
      backdropPointerDownDialog = target
      return
    }

    backdropPointerDownDialog = null
  })

  document.addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof Element)) return

    const closeButton = target.closest('[data-close-modal]')
    if (closeButton) {
      const modal = closeButton.closest('dialog')
      modal?.close()
      return
    }

    const trigger = target.closest<HTMLElement>('[data-open-modal]')
    if (trigger) {
      const modalId = trigger.dataset.openModal
      const modal = modalId ? document.getElementById(modalId) : null

      if (modal instanceof HTMLDialogElement) {
        if (!modal.open) modal.showModal()
      } else {
        console.warn(`Modal con ID "${modalId}" no encontrado o no es un <dialog>`)
      }
      return
    }

    if (target instanceof HTMLDialogElement && target.classList.contains('modal-dialog') && backdropPointerDownDialog === target && isClickOutsideDialog(target, event.clientX, event.clientY)) {
      target.close()
    }

    backdropPointerDownDialog = null
  })
}

// Inicializar con View Transitions de Astro
document.addEventListener('astro:page-load', initModalSystem)

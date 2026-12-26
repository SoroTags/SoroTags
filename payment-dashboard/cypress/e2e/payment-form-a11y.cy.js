describe('Payment form accessibility', () => {
  beforeEach(() => {
    cy.visit('/')
    cy.get('form.payment-form').should('be.visible')
    cy.injectAxe()
  })

  it('reports no axe violations on the payment form', () => {
    cy.checkA11y('form.payment-form')
  })

  it('reaches recipient, amount and Send Payment with Tab in that order', () => {
    cy.get('#recipient').focus()
    cy.press(Cypress.Keyboard.Keys.TAB)
    cy.focused().should('have.id', 'amount')
    cy.press(Cypress.Keyboard.Keys.TAB)
    cy.focused().should('have.attr', 'type', 'submit').and('contain.text', 'Send Payment')
  })

  it('announces the result when the form is submitted with Enter', () => {
    cy.get('#amount').type('{enter}')
    cy.get('form.payment-form [role="status"]')
      .should('have.attr', 'aria-live', 'polite')
      .and('contain.text', 'Enter a recipient and an amount greater than zero.')
  })

  it('gives accessible copy feedback for the recipient address and tag', () => {
    const address = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
    cy.get('#recipient').type(address)
    cy.get('form.payment-form button[data-copy="recipient"]').click()
    cy.get('form.payment-form [role="status"]')
      .should('have.attr', 'aria-live', 'polite')
      .and('contain.text', 'Recipient address copied')
    cy.get('form.payment-form [data-copy-feedback="recipient"]')
      .should('be.visible')
      .and('contain.text', 'Copied')

    cy.get('form.payment-form button[data-copy="tag"]').click()
    cy.get('form.payment-form [role="status"]')
      .should('have.attr', 'aria-live', 'polite')
      .and('contain.text', 'Tag copied')
    cy.get('form.payment-form [data-copy-feedback="tag"]')
      .should('be.visible')
      .and('contain.text', 'Copied')
  })

  it('does not announce a copy confirmation when there is nothing to copy', () => {
    cy.get('#recipient').clear()
    cy.get('form.payment-form button[data-copy="recipient"]').should('be.disabled')
    cy.get('form.payment-form [role="status"]').should('not.contain.text', 'copied')
  })

  it('distinguishes submitted, confirmed and failed payment states', () => {
    cy.intercept('POST', '**/payments', { statusCode: 202, body: { id: 'pay-1', status: 'submitted' } }).as('submitPayment')
    cy.get('#recipient').type('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF')
    cy.get('#amount').type('10')
    cy.get('form.payment-form button[type="submit"]').click()
    cy.wait('@submitPayment')
    cy.get('form.payment-form [data-payment-state]')
      .should('have.attr', 'data-payment-state', 'submitted')
      .and('contain.text', 'Submitted')

    cy.intercept('GET', '**/payments/pay-1', { statusCode: 200, body: { id: 'pay-1', status: 'confirmed' } }).as('confirmPayment')
    cy.get('form.payment-form [data-payment-state]')
      .should('have.attr', 'data-payment-state', 'confirmed')
      .and('contain.text', 'Confirmed')

    cy.intercept('POST', '**/payments', { statusCode: 400, body: { error: 'insufficient balance' } }).as('failPayment')
    cy.get('#amount').clear().type('10')
    cy.get('form.payment-form button[type="submit"]').click()
    cy.wait('@failPayment')
    cy.get('form.payment-form [data-payment-state]')
      .should('have.attr', 'data-payment-state', 'failed')
      .and('contain.text', 'Failed')
  })
})

describe('Wallet dialog accessibility', () => {
  beforeEach(() => {
    cy.visit('/')
    cy.injectAxe()
    cy.contains('button', 'Connect Wallet').click()
    cy.contains('#wallet-menu-dropdown button', 'Connect').click()
    cy.get('[role="dialog"]').should('be.visible')
    cy.contains('[role="dialog"] button', 'Freighter')
  })

  it('reports no axe violations in the wallet dialog', () => {
    cy.checkA11y('[role="dialog"]')
  })

  it('keeps Tab inside the dialog', () => {
    cy.get('[role="dialog"] button').last().focus()
    cy.press(Cypress.Keyboard.Keys.TAB)
    cy.focused().should('have.attr', 'aria-label', 'Close wallet selection')
  })

  it('closes on Escape and returns focus to the wallet button', () => {
    cy.get('body').type('{esc}')
    cy.get('[role="dialog"]').should('not.exist')
    cy.focused().should('have.class', 'wallet-menu-trigger')
  })
})

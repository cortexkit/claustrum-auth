// The routing service's sample account choice and expected model retirement report.
export const retiredChoice = {
  account_id: 'a',
  admission_id: 'd8db12b8-55e4-88e1-85b1-a7dbb073b557',
  credential_id: 'c',
}

export const retiredReport = {
  account_id: 'a',
  admission_id: 'd8db12b8-55e4-88e1-85b1-a7dbb073b557',
  credential_id: 'c',
  kind: 'model_retired',
  model: 'fixture-retired-model',
  provider: 'opencode-go',
  provider_code: 'ModelDeprecated',
  status: 410,
}

export const retiredBody = JSON.stringify({
  error: {
    type: 'ModelDeprecated',
    message: 'provider error text that must not reach routing',
  },
})

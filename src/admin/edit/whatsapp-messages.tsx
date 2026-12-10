'use client'

/**
 * Studio → WhatsApp messages: a live preview under each message, as the applicant will see it,
 * filled in for a sample applicant. Uses the real scholarship deadline, so the preview leaves out
 * the deadline line exactly when the WhatsApp button would.
 */
import React, { useEffect, useState } from 'react'
import { useFormFields } from '@payloadcms/ui'
import { DEFAULT_FOLLOW_UPS, renderFollowUp, scholarshipDeadline, type FollowUpStage } from '../../lib/whatsapp-followup'

const SAMPLE = { name: 'Iyunade', programme: 'Data Analysis', link: 'skillsair.com/r/UhJJibsqkz' }

function useDeadline() {
  const [deadline, setDeadline] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    fetch('/api/globals/scholarship-window?depth=0', { credentials: 'include' })
      .then((response) => (response.ok ? response.json() : null))
      .then((window) => live && setDeadline(scholarshipDeadline(window)))
      .catch(() => live && setDeadline(null))
    return () => {
      live = false
    }
  }, [])
  return deadline
}

export function WhatsAppPlaceholderHelp() {
  const deadline = useDeadline()
  return (
    <section className="sa-wa-help" aria-label="How these messages work">
      <p>
        Clicking <strong>WhatsApp</strong> on an applicant’s page opens the chat with the message for their stage already typed. Check it and press send.
      </p>
      <p>Put these anywhere in a message and they are filled in for each person:</p>
      <ul>
        <li>
          <code>{'{name}'}</code> their first name (“there” if missing)
        </li>
        <li>
          <code>{'{programme}'}</code> the programme they chose (“a SkillsAir programme” if none)
        </li>
        <li>
          <code>{'{link}'}</code> their personal link that continues from where they stopped
        </li>
        <li>
          <code>{'{deadline}'}</code> the day the scholarship window closes.{' '}
          {deadline === undefined
            ? null
            : deadline
              ? `Right now: ${deadline}.`
              : 'The window is closed or its closing date has passed, so lines with {deadline} are left out until you set a new date in Scholarship window.'}
        </li>
      </ul>
      <p className="sa-muted">
        Leave a message empty to use the standard one. Stages with no message (and Lost applicants) open a blank chat. *Stars* make text bold in WhatsApp.
      </p>
    </section>
  )
}

export function WhatsAppMessagePreview({ stage }: { stage: FollowUpStage }) {
  const value = useFormFields(([fields]) => fields[stage]?.value) as string | undefined
  const deadline = useDeadline()
  const template = value?.trim() ? value : (DEFAULT_FOLLOW_UPS[stage] ?? '')
  if (!template) {
    return <p className="sa-muted sa-wa-preview__empty">No message: the button opens a blank chat for this stage.</p>
  }
  const text = renderFollowUp(template, { ...SAMPLE, deadline: deadline ?? null })
  return (
    <figure className="sa-wa-preview">
      <figcaption className="sa-muted">
        Preview for a sample applicant{value?.trim() ? '' : ' (standard message)'}
      </figcaption>
      <div className="sa-chat">
        <div className="sa-chat__row sa-chat__row--out">
          <div className="sa-chat__bubble sa-chat__bubble--out">
            <p className="sa-wa-preview__text">{text}</p>
          </div>
        </div>
      </div>
    </figure>
  )
}

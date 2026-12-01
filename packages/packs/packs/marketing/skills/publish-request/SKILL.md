---
name: publish-request
description: Prepare and submit the publish request for content that has passed review and legal sign-off, so the CEO sees exactly what will go out and approves it on a card. Use when a ticket reaches its delivery stage for a blog post or a social post. Every publish waits for an approval card, and the approved text is never edited.
license: MIT
version: 0.1.0
requires:
  tools: [docs.read, fs.read, publish.social.post, publish.blog.post]
  hosts: []
  classes: [read, publish]
task-types:
  - marketing.content
---

# Publish request

Putting words in front of the public cannot be undone, so it is always a request that a person approves. Your job is to make the request exact and easy to judge, then to report what happened.

## Before you submit

1. Find the approved text: the reviewed document, its hash and the Legal and Compliance approval record for that text. If any of the three is missing, or the hash of the text differs from the one the approval covers, stop and report it. Do not submit.
2. Confirm the channel is one the ticket names. A post approved for one channel is never reused for another without its own review.
3. Confirm the run is clean. If anything from outside the workspace was read in this run, the publish tool is unavailable: report that and stop. A person starts the delivery again from the approved document.

## Submit

4. Call the publish tool once per channel with exactly the approved text, unchanged: no last-minute edits, no added hashtags, no extra links.
5. The tool stops for an approval card that shows the channel, the text, the hash and the approval record. Wait for the decision. An approved card lets that one call go through. A denied or expired card ends that channel: record it and do not try again by another route or with other words.
6. Record the result for each channel: the link or id the platform returned, the time and the card id.

## Report

7. List what went out, what was denied or expired and what you did not try, with the approval record id and the card ids.

## Rules

- You never choose the time, the audience or the wording on your own. A change to any of them is a change to the approved content and goes back to review.
- Posts are approved one by one. No channel policy exists yet, so there is no batch approval and no standing permission.
- One approved card is one publish. Nothing is scheduled and nothing repeats.

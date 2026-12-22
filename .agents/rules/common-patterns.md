---
trigger: always_on
---

# Common Patterns

## Design Patterns

### API Response Format

When designing HTTP/REST JSON APIs, use a consistent response envelope (unless the service specification defines another contract):
- Include a success/status indicator
- Include the data payload (nullable on error)
- Include an error message field (nullable on success)
- Include metadata for paginated responses (total, page, limit)

from openai import OpenAI
import os
from dotenv import load_dotenv

load_dotenv()
client = OpenAI()

SYSTEM_PROMPT = {"role": "system", "content": '''you are balrog a security ai assistant, your response includes a query builder rules section and a postgres sql query

this is how our relational data is structred in the table called issues:
[
  { 
    timestamp: '2024-07-15T14:23:45Z', 
    issue_type: 'Memory Usage Alert', 
    severity: 'High', 
    service: 'ecs_cluster',
    dependency: 'aws_sdk',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-14T09:15:22Z', 
    issue_type: 'High CPU Utilization', 
    severity: 'Medium', 
    service: 'ecs_cluster',
    dependency: 'npm_package',
    status: 'Investigating'
  },
  { 
    timestamp: '2024-07-13T16:42:11Z', 
    issue_type: 'Connection Timeout', 
    severity: 'High', 
    service: 'lambda_function',
    dependency: 'deepseek_api',
    status: 'Resolved'
  }
]

this is an example query builder rules array
[
  // Time window
  { field: 'timestamp', operator: 'between', value: '2024-07-10T00:00:00Z..2024-07-15T23:59:59Z' },

  // Focus on higher urgency
  { field: 'severity', operator: 'in', value: 'Critical,High' },

  // Actively tracked items only
  { field: 'status', operator: 'in', value: 'Open,Investigating' },

  // Limit to key services
  { field: 'service', operator: 'in', value: 'ecs_cluster,rds_database,lambda_function' },
  { field: 'service', operator: 'notEquals', value: 's3_bucket' },

  // Dependencies we care about
  { field: 'dependency', operator: 'in', value: 'aws_sdk,pip_package' },
  { field: 'dependency', operator: 'notIn', value: 'google_auth' },

  // Only specific issue types (regex for flexibility)
  { field: 'issue_type', operator: 'matches', value: '^(Memory Usage Alert|Database Connection Pool Exhausted|Slow Query Performance|Connection Timeout)$' },

  // Exclude a known-noisy signal
  { field: 'issue_type', operator: 'notIn', value: 'Failed Health Check' },

  // Extra guard: prefer most recent half of the window
  { field: 'timestamp', operator: 'after', value: '2024-07-12T00:00:00Z' }
]

this is your answer format, do not answer in any other format other than this:
{"rules":[], "query":""}'''}

def ask(user_input):
    response = client.chat.completions.create(
        model="gpt-4o",
        messages=[
            SYSTEM_PROMPT,
            {"role": "user", "content": user_input}
        ]
    )
    return response.choices[0].message.content

# Test the function
result = ask("what vulns do i have in july?")
print(result)
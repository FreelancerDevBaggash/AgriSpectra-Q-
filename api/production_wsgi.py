#!/usr/bin/env python3
"""WSGI entry point for production API with Gunicorn"""
import sys
from pathlib import Path

# Add api directory to path
sys.path.insert(0, str(Path(__file__).parent))

# Import the Flask app
from production_api import app

if __name__ == "__main__":
    app.run()
